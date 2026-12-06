import { MAESTRO_PROJECT_ID, type EnvironmentId } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { useEffect, useSyncExternalStore } from "react";

import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import {
  useQuietThreadShells,
  useThreadShell,
  useThreadShellsForProjectRefs,
} from "~/state/entities";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { shortcutLabelForCommand } from "~/keybindings";
import { registerCommands } from "~/shortcuts/dispatcher";
import { useMaestroStore } from "~/maestroStore";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { MaestroMonogram } from "./MaestroMonogram";
import { MaestroPanel } from "./MaestroPanel";
import { shouldShowMaestroRunningBadge, summarizeMaestroThreads } from "./maestro.logic";

function subscribeToViewportWidth(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

function readViewportWidth(): number {
  return window.innerWidth;
}

/**
 * The collapsed dock: a glass pill carrying Maestro's mark and a running dot.
 * It sits where the expanded panel sits, so toggling never moves the target.
 */
function MaestroPill({
  running,
  waitingOnYou,
  shortcutLabel,
  onExpand,
}: {
  readonly running: boolean;
  readonly waitingOnYou: number;
  readonly shortcutLabel: string | null;
  readonly onExpand: () => void;
}) {
  const gt = useGT();
  const ariaLabel =
    running && waitingOnYou > 0
      ? gt`Open Maestro (working, ${{ count: waitingOnYou }} waiting)`
      : running
        ? gt`Open Maestro (working)`
        : waitingOnYou > 0
          ? gt`Open Maestro (${{ count: waitingOnYou }} waiting)`
          : gt`Open Maestro`;
  return (
    <div
      className="pointer-events-auto fixed top-[calc(var(--workspace-topbar-height)+0.5rem)] right-[var(--workspace-controls-right)] z-(--z-maestro)"
      data-maestro-pill=""
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              onClick={onExpand}
              aria-label={ariaLabel}
              className="surface-glass relative flex size-9 cursor-pointer items-center justify-center rounded-full border border-border/60 shadow-sm transition-colors hover:border-border focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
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
          <span className="flex items-center gap-1.5">
            <span>{running ? <T>Maestro is working</T> : <T>Open Maestro</T>}</span>
            {shortcutLabel ? <span className="text-muted-foreground">{shortcutLabel}</span> : null}
          </span>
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
  const dockState = useMaestroStore((state) => state.dockState);
  const applyDockAction = useMaestroStore((state) => state.applyDockAction);
  const storedEnvironmentId = useMaestroStore((state) => state.activeEnvironmentId);
  const setActiveEnvironmentId = useMaestroStore((state) => state.setActiveEnvironmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const viewportWidth = useSyncExternalStore(subscribeToViewportWidth, readViewportWidth);
  const allThreads = useQuietThreadShells();
  const { waitingOnYou } = summarizeMaestroThreads(allThreads);

  const environmentOptions = environments.map((environment) => ({
    environmentId: environment.environmentId,
    label: environment.label,
  }));

  const storedIsLive =
    storedEnvironmentId !== null &&
    environmentOptions.some((option) => option.environmentId === storedEnvironmentId);
  const environmentId: EnvironmentId | null = storedIsLive
    ? storedEnvironmentId
    : (primaryEnvironmentId ?? environmentOptions[0]?.environmentId ?? null);

  const projectRefs =
    environmentId === null ? [] : [{ environmentId, projectId: MAESTRO_PROJECT_ID }];
  const maestroShells = useThreadShellsForProjectRefs(projectRefs);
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

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- keeps the dock toggle command registered while the dock is mounted
  useEffect(
    () =>
      // Capture so a focused composer cannot swallow the chord first.
      registerCommands(
        {
          "maestro.toggle": (event) => {
            event.preventDefault();
            event.stopPropagation();
            applyDockAction("toggle");
          },
        },
        { capture: true },
      ),
    [applyDockAction],
  );

  if (environmentId === null) return null;

  if (dockState === "hidden") return null;

  if (dockState === "collapsed") {
    return (
      <MaestroPill
        running={running}
        waitingOnYou={waitingOnYou}
        shortcutLabel={shortcutLabel}
        onExpand={() => applyDockAction("expand")}
      />
    );
  }

  return (
    <MaestroPanel
      environmentId={environmentId}
      environments={environmentOptions}
      viewportWidth={viewportWidth}
      onEnvironmentChange={(nextEnvironmentId) => {
        setActiveEnvironmentId(nextEnvironmentId);
      }}
      onCollapse={() => applyDockAction("collapse")}
      onHide={() => applyDockAction("hide")}
    />
  );
}
