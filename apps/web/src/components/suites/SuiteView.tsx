import { scopeThreadRef } from "@kcode/client-runtime/environment";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { EnvironmentId, SuiteId } from "@kcode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  BellIcon,
  BrainIcon,
  FileTextIcon,
  ListChecksIcon,
  type LucideIcon,
  MessagesSquareIcon,
} from "lucide-react";
import { type CSSProperties, type ReactNode, useRef, useState } from "react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { isElectron } from "~/env";
import { RESIZABLE_WIDTH_PROPERTY, useResizableWidth } from "~/hooks/useResizableWidth";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import ChatView from "../ChatView";
import { RightPanelResizeHandle } from "../preview/RightPanelResizeHandle";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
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

const DETAILS_WIDTH_STORAGE_KEY = "kcode.suiteDetailsWidth";
const DETAILS_DEFAULT_WIDTH = 380;
const DETAILS_MIN_WIDTH = 320;
const DETAILS_MAX_WIDTH = 720;
/** The chat column needs this much before the details pane may widen. */
const CHAT_MIN_WIDTH = 480;
const KEYBOARD_RESIZE_STEP = 16;

export function SuiteView({
  environmentId,
  suiteId,
  artifact,
}: {
  readonly environmentId: EnvironmentId;
  readonly suiteId: SuiteId;
  readonly artifact?: string | null | undefined;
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

  return <SuiteContent environmentId={environmentId} suite={suite} artifact={artifact ?? null} />;
}

function SuiteContent({
  environmentId,
  suite,
  artifact,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
  readonly artifact: string | null;
}) {
  const gt = useGT();
  const [tab, setTab] = useState<SuiteTab>(
    artifact !== null ? "artifacts" : suite.needsYou.length > 0 ? "needs-you" : "artifacts",
  );
  // null follows the width: the pane is inline on a wide Suite and a closed sheet on a narrow one.
  // A deep-linked artifact opens the pane so the link lands on the artifact itself.
  const [detailsOpen, setDetailsOpen] = useState<boolean | null>(artifact !== null ? true : null);
  const detailsRef = useRef<HTMLElement>(null);
  const [detailsMaxWidth, setDetailsMaxWidth] = useState(DETAILS_MAX_WIDTH);
  const {
    width: detailsWidth,
    setWidth: setDetailsWidth,
    reset: resetDetailsWidth,
    handlers: detailsResizeHandlers,
  } = useResizableWidth({
    storageKey: DETAILS_WIDTH_STORAGE_KEY,
    defaultWidth: DETAILS_DEFAULT_WIDTH,
    minWidth: DETAILS_MIN_WIDTH,
    maxWidth: detailsMaxWidth,
    edge: "left",
  });
  const threadRef = scopeThreadRef(environmentId, suite.coordinatorThreadId);
  const shell = useQuietThreadShell(threadRef);
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const hasMessages = (shell?.itemCount ?? 0) > 0;
  const running = shell?.latestRun?.status === "running";

  return (
    <SidebarInset
      {...workspaceAreaProps("suite", 1, gt`Suite`)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="@container/suite relative flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <SuiteHeader
            environmentId={environmentId}
            suite={suite}
            detailsOpen={detailsOpen}
            onToggleDetails={() =>
              setDetailsOpen(detailsRef.current?.getClientRects().length === 0)
            }
          />
          <div className="relative flex min-h-0 flex-1 flex-col" data-suite-conversation="">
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
        </div>

        <aside
          ref={(host) => {
            detailsRef.current = host;
            const row = host?.parentElement;
            if (!row) return;
            const measure = () => {
              setDetailsMaxWidth(
                Math.max(
                  DETAILS_MIN_WIDTH,
                  Math.min(DETAILS_MAX_WIDTH, row.clientWidth - CHAT_MIN_WIDTH),
                ),
              );
            };
            measure();
            return observeResize(row, measure);
          }}
          className={cn(
            "min-h-0 shrink-0 flex-col border-l border-border/60 bg-background @min-[900px]/suite:relative @min-[900px]/suite:w-(--resizable-width)",
            "@max-[899px]/suite:absolute @max-[899px]/suite:top-(--workspace-topbar-height) @max-[899px]/suite:right-0 @max-[899px]/suite:bottom-0 @max-[899px]/suite:z-20 @max-[899px]/suite:w-full @max-[899px]/suite:max-w-96 @max-[899px]/suite:shadow-lg",
            detailsOpen === null
              ? "hidden @min-[900px]/suite:flex"
              : detailsOpen
                ? "flex"
                : "hidden",
          )}
          style={{ [RESIZABLE_WIDTH_PROPERTY]: `${detailsWidth}px` } as CSSProperties}
          data-suite-details=""
        >
          <RightPanelResizeHandle
            handlers={detailsResizeHandlers}
            label={gt`Resize Suite details`}
            className="@max-[899px]/suite:hidden"
            tabIndex={0}
            aria-valuenow={detailsWidth}
            aria-valuemin={DETAILS_MIN_WIDTH}
            aria-valuemax={detailsMaxWidth}
            onDoubleClick={resetDetailsWidth}
            onKeyDown={(event) => {
              if (event.altKey || event.ctrlKey || event.metaKey) return;
              let nextWidth: number;
              switch (event.key) {
                case "ArrowLeft":
                  nextWidth = detailsWidth + KEYBOARD_RESIZE_STEP;
                  break;
                case "ArrowRight":
                  nextWidth = detailsWidth - KEYBOARD_RESIZE_STEP;
                  break;
                case "Home":
                  nextWidth = DETAILS_MIN_WIDTH;
                  break;
                case "End":
                  nextWidth = detailsMaxWidth;
                  break;
                default:
                  return;
              }
              event.preventDefault();
              event.stopPropagation();
              setDetailsWidth(nextWidth);
            }}
          />
          <SuiteDetailsTabs suite={suite} tab={tab} onTabChange={setTab} />
          {tab === "needs-you" ? (
            <SuiteNeedsYouPanel environmentId={environmentId} suite={suite} />
          ) : tab === "artifacts" ? (
            <SuiteArtifactsPanel
              key={artifact ?? ""}
              environmentId={environmentId}
              suite={suite}
              initialArtifact={artifact ?? undefined}
            />
          ) : tab === "commitments" ? (
            <SuiteCommitmentsPanel environmentId={environmentId} suite={suite} />
          ) : tab === "memories" ? (
            <SuiteMemoriesPanel environmentId={environmentId} suite={suite} />
          ) : (
            <SuiteThreadsPanel environmentId={environmentId} suite={suite} />
          )}
        </aside>
      </div>
    </SidebarInset>
  );
}

/**
 * The pane's own tab bar, level with the Suite header. Narrow panes keep icons, counts and only
 * the open tab's label so all five tabs fit; wider panes show every label. Where the pane is a
 * sheet, the floating Maestro button sits over this strip's right end.
 */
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
    <div
      className={cn(
        "@container/suite-details-tabs flex h-(--workspace-topbar-height) shrink-0 items-center px-3 @max-[899px]/suite:pr-14",
        isElectron &&
          "@min-[900px]/suite:[-webkit-app-region:drag] @min-[900px]/suite:wco:pr-(--workspace-native-controls-inset)",
      )}
      data-suite-details-tabs=""
    >
      <div className="flex min-w-0 flex-1 items-center overflow-x-auto overflow-y-hidden py-1 [-webkit-app-region:no-drag]">
        <ToggleGroup
          aria-label={gt`Suite details`}
          variant="segmented"
          size="compact"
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
          <SuiteDetailsTab
            value="needs-you"
            icon={BellIcon}
            label={<T>Needs you</T>}
            count={suite.needsYou.length}
            attention
            active={tab === "needs-you"}
          />
          <SuiteDetailsTab
            value="artifacts"
            icon={FileTextIcon}
            label={<T>Artifacts</T>}
            count={suite.artifacts.length}
            active={tab === "artifacts"}
          />
          <SuiteDetailsTab
            value="commitments"
            icon={ListChecksIcon}
            label={<T>Commitments</T>}
            count={openCommitmentCount}
            active={tab === "commitments"}
          />
          <SuiteDetailsTab
            value="memories"
            icon={BrainIcon}
            label={<T>Memories</T>}
            count={suite.memoryCount}
            active={tab === "memories"}
          />
          <SuiteDetailsTab
            value="threads"
            icon={MessagesSquareIcon}
            label={<T>Threads</T>}
            count={visibleMemberCount}
            active={tab === "threads"}
          />
        </ToggleGroup>
      </div>
    </div>
  );
}

function SuiteDetailsTab({
  value,
  icon: Icon,
  label,
  count,
  attention = false,
  active,
}: {
  readonly value: SuiteTab;
  readonly icon: LucideIcon;
  readonly label: ReactNode;
  readonly count: number;
  readonly attention?: boolean;
  readonly active: boolean;
}) {
  return (
    <SharedTooltipTrigger render={<Toggle value={value} />} label={label} side="bottom">
      <Icon />
      <span className="flex items-center gap-1 whitespace-nowrap">
        <span className={active ? undefined : "@max-[560px]/suite-details-tabs:sr-only"}>
          {label}
        </span>
        {count === 0 ? null : attention ? (
          <Badge size="sm" variant="warning">
            <span className="tabular-nums">{count}</span>
          </Badge>
        ) : (
          <span className="text-xs tabular-nums">{count}</span>
        )}
      </span>
    </SharedTooltipTrigger>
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
