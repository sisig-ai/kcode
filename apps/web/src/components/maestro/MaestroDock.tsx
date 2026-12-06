import { MAESTRO_PROJECT_ID, type EnvironmentId } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { useThreadShell, useThreadShellsForProjectRefs } from "~/state/entities";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { resolveShortcutCommand, shortcutLabelForCommand } from "~/keybindings";
import { useMaestroStore } from "~/maestroStore";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { MaestroMonogram } from "./MaestroMonogram";
import { MaestroPanel } from "./MaestroPanel";
import { shouldShowMaestroRunningBadge } from "./maestro.logic";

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
  shortcutLabel,
  onExpand,
}: {
  readonly running: boolean;
  readonly shortcutLabel: string | null;
  readonly onExpand: () => void;
}) {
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
              aria-label={running ? "Open Maestro (working)" : "Open Maestro"}
              className="surface-glass relative flex size-9 cursor-pointer items-center justify-center rounded-full border border-border/60 shadow-sm transition-colors hover:border-border focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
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
        </TooltipTrigger>
        <TooltipPopup side="bottom">
          {shortcutLabel ? `Maestro (${shortcutLabel})` : "Maestro"}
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

  const environmentOptions = useMemo(
    () =>
      environments.map((environment) => ({
        environmentId: environment.environmentId,
        label: environment.label,
      })),
    [environments],
  );

  const environmentId = useMemo<EnvironmentId | null>(() => {
    const storedIsLive =
      storedEnvironmentId !== null &&
      environmentOptions.some((option) => option.environmentId === storedEnvironmentId);
    if (storedIsLive) return storedEnvironmentId;
    if (primaryEnvironmentId !== null) return primaryEnvironmentId;
    return environmentOptions[0]?.environmentId ?? null;
  }, [environmentOptions, primaryEnvironmentId, storedEnvironmentId]);

  const projectRefs = useMemo(
    () => (environmentId === null ? [] : [{ environmentId, projectId: MAESTRO_PROJECT_ID }]),
    [environmentId],
  );
  const maestroShells = useThreadShellsForProjectRefs(projectRefs);
  const runningThreadCount = maestroShells.filter(
    (shell) => shell.latestTurn?.state === "running",
  ).length;
  // The cached conversation's own shell is enough for the badge — no detail
  // stream is opened while the pill is all that is on screen.
  const cachedThreadRef = useMaestroStore((state) =>
    environmentId === null ? null : (state.threadRefByEnvironment[environmentId] ?? null),
  );
  const cachedThreadShell = useThreadShell(cachedThreadRef);
  const running = shouldShowMaestroRunningBadge({
    maestroTurnState: cachedThreadShell?.latestTurn?.state ?? null,
    projectRunningThreadCount: runningThreadCount,
  });

  const shortcutLabel = shortcutLabelForCommand(keybindings, "maestro.toggle");

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("[data-keybinding-capture]")
      ) {
        return;
      }
      if (resolveShortcutCommand(event, keybindings) !== "maestro.toggle") return;
      event.preventDefault();
      event.stopPropagation();
      applyDockAction("toggle");
    };

    // Capture so a focused composer cannot swallow the chord first.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [applyDockAction, keybindings]);

  if (environmentId === null) return null;

  if (dockState === "hidden") return null;

  if (dockState === "collapsed") {
    return (
      <MaestroPill
        running={running}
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
