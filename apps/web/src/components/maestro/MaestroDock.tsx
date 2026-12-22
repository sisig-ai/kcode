import { MAESTRO_PROJECT_ID } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, msg, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { requestWorkspaceFocus } from "../../lib/workspaceFocus";

import { useQuietThreadShells, useThreadShell } from "~/state/entities";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { environmentThreadShells } from "~/state/threads";
import { shortcutLabelForCommand } from "~/keybindings";
import { registerCommands } from "~/shortcuts/dispatcher";
import { useMaestroStore } from "~/maestroStore";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";
import { MaestroMonogram } from "./MaestroMonogram";
import { MaestroPanel } from "./MaestroPanel";
import {
  clampMaestroPillPosition,
  exceedsMaestroDragThreshold,
  shouldShowMaestroRunningBadge,
  summarizeMaestroThreads,
  type MaestroPillPosition,
  type MaestroViewport,
} from "./maestro.logic";
import { openMaestroWindow, subscribeMaestroWindowMessages } from "./maestroWindow";
import { useMaestroEnvironment } from "./useMaestroEnvironment";

function subscribeToViewportResize(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

function readViewportWidth(): number {
  return window.innerWidth;
}

function readViewportHeight(): number {
  return window.innerHeight;
}

interface MaestroPillDrag {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly originX: number;
  readonly originY: number;
  moved: boolean;
  position: MaestroPillPosition | null;
}

/**
 * The collapsed dock: a glass pill carrying Maestro's mark and a running dot.
 * It sits where the expanded panel sits, so toggling never moves the target —
 * unless you drag it, and then it stays where you left it.
 */
function MaestroPill({
  running,
  waitingOnYou,
  shortcutLabel,
  position,
  viewport,
  ownWindow = false,
  onMove,
  onActivate,
}: {
  readonly running: boolean;
  readonly waitingOnYou: number;
  readonly shortcutLabel: string | null;
  readonly position: MaestroPillPosition | null;
  readonly viewport: MaestroViewport;
  readonly ownWindow?: boolean;
  readonly onMove: (position: MaestroPillPosition) => void;
  readonly onActivate: () => void;
}) {
  const gt = useGT();
  const [dragPosition, setDragPosition] = useState<MaestroPillPosition | null>(null);
  const dragRef = useRef<MaestroPillDrag | null>(null);
  const suppressClickRef = useRef(false);
  const renderedPosition = dragPosition ?? position;
  const ariaLabel = ownWindow
    ? gt`Maestro is open in its own window`
    : running && waitingOnYou > 0
      ? gt`Open Maestro (working, ${{ count: waitingOnYou }} waiting)`
      : running
        ? gt`Open Maestro (working)`
        : waitingOnYou > 0
          ? gt`Open Maestro (${{ count: waitingOnYou }} waiting)`
          : gt`Open Maestro`;

  const onPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    suppressClickRef.current = false;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: rect.left,
      originY: rect.top,
      moved: false,
      position: null,
    };
  };

  const onPointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    if (!drag.moved) {
      if (
        !exceedsMaestroDragThreshold(
          { x: drag.startX, y: drag.startY },
          { x: event.clientX, y: event.clientY },
        )
      ) {
        return;
      }
      drag.moved = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    const next = clampMaestroPillPosition(
      {
        x: drag.originX + event.clientX - drag.startX,
        y: drag.originY + event.clientY - drag.startY,
      },
      viewport,
    );
    drag.position = next;
    setDragPosition(next);
  };

  const onPointerUp = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (!drag.moved) return;
    suppressClickRef.current = true;
    if (drag.position !== null) onMove(drag.position);
    setDragPosition(null);
  };

  const onPointerCancel = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragPosition(null);
  };

  return (
    <div
      className={
        renderedPosition === null
          ? "pointer-events-auto fixed top-[calc(var(--workspace-topbar-height)+0.5rem)] right-[var(--workspace-controls-right)] z-(--z-maestro)"
          : "pointer-events-auto fixed z-(--z-maestro)"
      }
      style={
        renderedPosition === null
          ? undefined
          : { left: renderedPosition.x, top: renderedPosition.y }
      }
      data-maestro-pill=""
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              onClick={() => {
                if (suppressClickRef.current) {
                  suppressClickRef.current = false;
                  return;
                }
                onActivate();
              }}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerCancel}
              aria-label={ariaLabel}
              className="surface-glass relative flex size-9 cursor-grab touch-none items-center justify-center rounded-full border border-border/60 shadow-sm transition-colors hover:border-border focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
            />
          }
        >
          <MaestroMonogram className="size-5" />
          {running ? (
            <span
              aria-hidden
              data-maestro-running-badge=""
              className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-maestro-accent ring-2 ring-background"
            />
          ) : null}
          {waitingOnYou > 0 ? (
            <span
              aria-hidden
              data-maestro-waiting-badge=""
              className="absolute -right-0.5 -bottom-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-warning px-1 font-semibold text-3xs text-warning-foreground ring-2 ring-background"
            >
              {waitingOnYou > 9 ? "9+" : waitingOnYou}
            </span>
          ) : null}
        </TooltipTrigger>
        <TooltipPopup side="bottom">
          {ownWindow ? (
            <T>Maestro is open in its own window</T>
          ) : (
            <span className="flex items-center gap-1.5">
              <span>{running ? <T>Maestro is working</T> : <T>Open Maestro</T>}</span>
              {shortcutLabel ? (
                <span className="text-muted-foreground">{shortcutLabel}</span>
              ) : null}
            </span>
          )}
        </TooltipPopup>
      </Tooltip>
    </div>
  );
}

/**
 * Mounted once by `AppSidebarLayout`, so Maestro survives navigation across
 * every authenticated route. Hidden renders nothing but still owns the
 * `maestro.toggle` shortcut.
 */
export function MaestroDock() {
  const m = useMessages();
  const dockState = useMaestroStore((state) => state.dockState);
  const applyDockAction = useMaestroStore((state) => state.applyDockAction);
  const pillPosition = useMaestroStore((state) => state.pillPosition);
  const setPillPosition = useMaestroStore((state) => state.setPillPosition);
  const panelPosition = useMaestroStore((state) => state.panelPosition);
  const setPanelPosition = useMaestroStore((state) => state.setPanelPosition);
  const poppedOut = useMaestroStore((state) => state.poppedOut);
  const setPoppedOut = useMaestroStore((state) => state.setPoppedOut);
  const homeEmbedded = useMaestroStore((state) => state.homeEmbedded);
  const { environmentId, environmentOptions, setActiveEnvironmentId } = useMaestroEnvironment();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const viewportWidth = useSyncExternalStore(subscribeToViewportResize, readViewportWidth);
  const viewportHeight = useSyncExternalStore(subscribeToViewportResize, readViewportHeight);
  const allThreads = useQuietThreadShells();
  const { waitingOnYou } = summarizeMaestroThreads(allThreads);

  const projectRefs =
    environmentId === null ? [] : [{ environmentId, projectId: MAESTRO_PROJECT_ID }];
  const maestroShells = useAtomValue(
    environmentThreadShells.threadShellsForProjectRefsAtom(projectRefs),
  );
  const runningThreadCount = maestroShells.filter(
    (shell) => shell.latestRun?.status === "running",
  ).length;
  // The cached conversation's own shell is enough for the badge — no detail
  // stream is opened while the pill is all that is on screen.
  const cachedThreadRef = useMaestroStore((state) =>
    environmentId === null ? null : (state.threadRefByEnvironment[environmentId] ?? null),
  );
  const cachedThreadShell = useThreadShell(cachedThreadRef);
  const running = shouldShowMaestroRunningBadge({
    maestroTurnState: cachedThreadShell?.latestRun?.status ?? null,
    projectRunningThreadCount: runningThreadCount,
  });

  const shortcutLabel = shortcutLabelForCommand(keybindings, "maestro.toggle");
  const viewport = { width: viewportWidth, height: viewportHeight };
  // Stored, not rewritten: a shrunken window only hides the pill's old spot,
  // and growing it back brings the pill home without a reset.
  const clampedPillPosition =
    pillPosition === null ? null : clampMaestroPillPosition(pillPosition, viewport);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- keeps the dock toggle command registered while the dock is mounted
  useEffect(
    () =>
      // Capture so a focused composer cannot swallow the chord first.
      registerCommands(
        {
          "maestro.toggle": (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (homeEmbedded) {
              requestWorkspaceFocus({ area: "composer" });
              return;
            }
            applyDockAction("toggle");
          },
        },
        { capture: true },
      ),
    [applyDockAction, homeEmbedded],
  );

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- mirrors the Maestro window's open, closed and dock messages into this window's dock
  useEffect(
    () =>
      subscribeMaestroWindowMessages((message) => {
        if (message.type === "opened") {
          setPoppedOut(true);
          return;
        }
        // The window writes the chat it picked to the same persisted store, so
        // reading it back is how the dock picks up where the window left off.
        void Promise.resolve(useMaestroStore.persist.rehydrate()).then(() => setPoppedOut(false));
        if (message.type === "dock") applyDockAction("expand");
      }),
    [applyDockAction, setPoppedOut],
  );

  const popOut = () => {
    if (openMaestroWindow()) {
      setPoppedOut(true);
      return;
    }
    toastManager.add({
      type: "warning",
      title: m(msg("Your browser blocked the Maestro window.")),
      description: m(msg("Allow pop-ups for this site, then try again.")),
    });
  };

  if (environmentId === null) return null;

  // Home embeds Maestro itself; the dock stays mounted for the shortcut only.
  if (homeEmbedded) return null;

  if (poppedOut) {
    return (
      <MaestroPill
        running={running}
        waitingOnYou={waitingOnYou}
        shortcutLabel={shortcutLabel}
        position={clampedPillPosition}
        viewport={viewport}
        ownWindow
        onMove={setPillPosition}
        onActivate={() => {
          openMaestroWindow();
        }}
      />
    );
  }

  if (dockState === "hidden") return null;

  if (dockState === "collapsed") {
    return (
      <MaestroPill
        running={running}
        waitingOnYou={waitingOnYou}
        shortcutLabel={shortcutLabel}
        position={clampedPillPosition}
        viewport={viewport}
        onMove={setPillPosition}
        onActivate={() => applyDockAction("expand")}
      />
    );
  }

  return (
    <MaestroPanel
      environmentId={environmentId}
      environments={environmentOptions}
      viewportWidth={viewportWidth}
      viewportHeight={viewportHeight}
      pillPosition={clampedPillPosition}
      panelPosition={panelPosition}
      onEnvironmentChange={(nextEnvironmentId) => {
        setActiveEnvironmentId(nextEnvironmentId);
      }}
      onCollapse={() => applyDockAction("collapse")}
      onHide={() => applyDockAction("hide")}
      onPopOut={popOut}
      onPanelMove={setPanelPosition}
      onResetPosition={() => {
        setPillPosition(null);
        setPanelPosition(null);
      }}
    />
  );
}
