/**
 * Maestro panel logic — everything the dock, finder, spawn dialog and empty
 * state decide that is worth testing without a DOM.
 *
 * Maestro is KCode's always-present orchestrator: an ordinary thread in the
 * reserved Maestro project that plans, spawns and steers other threads. The
 * panel is therefore only chrome around a normal chat surface, and all of its
 * rules (dock state machine, width clamp, agent-facing prompt text) live here.
 */
import type {
  EnvironmentId,
  OrchestrationV2RunStatus,
  ScopedThreadRef,
  ThreadId,
} from "@kcode/contracts";

/** Three-state dock persisted per window. */
const MAESTRO_DOCK_STATES = ["hidden", "collapsed", "expanded"] as const;
export type MaestroDockState = (typeof MAESTRO_DOCK_STATES)[number];

export const MAESTRO_DOCK_STORAGE_KEY = "kcode:maestro:state";
export const MAESTRO_DOCK_STORAGE_VERSION = 1;
export const MAESTRO_PANEL_WIDTH_STORAGE_KEY = "kcode:maestro:width";

export const MAESTRO_PANEL_DEFAULT_WIDTH = 400;
export const MAESTRO_PANEL_MIN_WIDTH = 320;
export const MAESTRO_PANEL_MAX_WIDTH = 560;
/** Main content that keeps its own room even with the panel docked. */
const MAESTRO_PANEL_MIN_VIEWPORT_CONTENT = 360;

export type MaestroDockAction = "toggle" | "expand" | "collapse" | "hide";

/**
 * The dock is a two-step machine on purpose: the toggle only ever moves
 * between the pill and the panel, so a stray shortcut never loses the panel —
 * hiding it is an explicit close.
 */
export function resolveMaestroDockState(
  current: MaestroDockState,
  action: MaestroDockAction,
): MaestroDockState {
  switch (action) {
    case "expand":
      return "expanded";
    case "collapse":
      return "collapsed";
    case "hide":
      return "hidden";
    case "toggle":
      return current === "expanded" ? "collapsed" : "expanded";
  }
}

export function readMaestroDockState(value: unknown): MaestroDockState {
  return value === "hidden" || value === "collapsed" || value === "expanded" ? value : "collapsed";
}

export function resolveMaestroPanelMaximumWidth(viewportWidth: number): number {
  return Math.max(
    MAESTRO_PANEL_MIN_WIDTH,
    Math.min(
      MAESTRO_PANEL_MAX_WIDTH,
      Math.floor(viewportWidth) - MAESTRO_PANEL_MIN_VIEWPORT_CONTENT,
    ),
  );
}

export function resolveInitialMaestroPanelWidth(
  storedWidth: number | null,
  viewportWidth: number,
): number {
  const preferredWidth =
    storedWidth === null || !Number.isFinite(storedWidth)
      ? MAESTRO_PANEL_DEFAULT_WIDTH
      : Math.max(MAESTRO_PANEL_MIN_WIDTH, storedWidth);
  return Math.min(preferredWidth, resolveMaestroPanelMaximumWidth(viewportWidth));
}

/**
 * The pill carries a running dot when Maestro itself is thinking or when any
 * thread in the Maestro project is still running.
 */
export function shouldShowMaestroRunningBadge(input: {
  readonly maestroTurnState: OrchestrationV2RunStatus | "idle" | null;
  readonly projectRunningThreadCount: number;
}): boolean {
  return input.maestroTurnState === "running" || input.projectRunningThreadCount > 0;
}

/** Suggestion chips on the empty conversation. Clicking one fills the composer. */
export const MAESTRO_SUGGESTIONS: ReadonlyArray<{ readonly id: string; readonly text: string }> = [
  { id: "plan-refactor", text: "Plan a refactor across threads" },
  { id: "fix-test", text: "Spawn a thread to fix the failing test" },
  { id: "status", text: "What are my threads doing?" },
];

/**
 * Maestro is agent-mediated: the spawn dialog does not call a thread-creation
 * RPC itself, it hands Maestro a structured instruction that its `maestro_*`
 * tools can act on unambiguously.
 */
export function composeMaestroSpawnMessage(input: {
  readonly projectTitle: string;
  readonly projectId: string;
  readonly modelLabel?: string | null;
  readonly providerLabel?: string | null;
  readonly runtimeModeLabel?: string | null;
  readonly prompt: string;
}): string {
  const model =
    input.providerLabel && input.modelLabel
      ? `${input.providerLabel} / ${input.modelLabel}`
      : (input.modelLabel ?? input.providerLabel ?? null);
  const modelPhrase = model && model.length > 0 ? `using ${model}` : null;
  const runtimePhrase =
    input.runtimeModeLabel && input.runtimeModeLabel.length > 0
      ? `with runtime mode ${input.runtimeModeLabel}`
      : null;
  const project = `the "${input.projectTitle.trim()}" project (${input.projectId})`;
  const instruction = [`Spawn a thread in ${project}`, modelPhrase, runtimePhrase]
    .filter((part): part is string => part !== null)
    .join(" ");

  return `${instruction}, then report its thread link.\n\n${input.prompt.trim()}`;
}

/** Steer is agent-mediated too: Maestro decides queue vs interrupt. */
export function composeMaestroSteerMessage(input: {
  readonly threadId: ThreadId | string;
  readonly title?: string | null;
  readonly message: string;
}): string {
  const title = input.title?.trim();
  const target = title && title.length > 0 ? `${input.threadId} ("${title}")` : `${input.threadId}`;
  return `Steer thread ${target}: ${input.message.trim()}`;
}

export interface MaestroThreadFinderRow {
  readonly ref: ScopedThreadRef;
  readonly title: string;
  readonly updatedAt: string | null;
  readonly running: boolean;
  readonly snippet: string | null;
}

export interface MaestroThreadFinderSource {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly updatedAt: string | null;
  readonly running?: boolean | ReadonlySet<string>;
}

export interface MaestroThreadFinderMatch {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly snippet: string;
}

/**
 * Rows are recent shells first (running ones on top), with search matches
 * folded in: a match that is already a row only contributes its snippet, and a
 * match the shell index does not know yet still gets a row.
 */
export function buildMaestroThreadFinderRows(input: {
  readonly source: ReadonlyArray<MaestroThreadFinderSource>;
  readonly matches?: ReadonlyArray<MaestroThreadFinderMatch>;
  readonly runningThreadKeys?: ReadonlySet<string>;
  readonly excludeThreadKey?: string | null;
  readonly limit?: number;
}): ReadonlyArray<MaestroThreadFinderRow> {
  const limit = input.limit ?? 30;
  const runningThreadKeys = input.runningThreadKeys;
  const rowsByKey = new Map<string, MaestroThreadFinderRow>();
  const snippetsByKey = new Map(
    (input.matches ?? []).map((match) => [
      `${match.environmentId}:${match.threadId}`,
      match.snippet,
    ]),
  );

  const isRunning = (threadKey: string, running: MaestroThreadFinderSource["running"]) => {
    if (running === undefined) return runningThreadKeys?.has(threadKey) ?? false;
    return typeof running === "boolean" ? running : running.has(threadKey);
  };

  for (const entry of input.source) {
    const threadKey = `${entry.environmentId}:${entry.threadId}`;
    if (input.excludeThreadKey && threadKey === input.excludeThreadKey) continue;
    rowsByKey.set(threadKey, {
      ref: { environmentId: entry.environmentId, threadId: entry.threadId },
      title: entry.title,
      updatedAt: entry.updatedAt,
      running: isRunning(threadKey, entry.running),
      snippet: snippetsByKey.get(threadKey) ?? null,
    });
  }

  for (const match of input.matches ?? []) {
    const threadKey = `${match.environmentId}:${match.threadId}`;
    if (input.excludeThreadKey && threadKey === input.excludeThreadKey) continue;
    if (rowsByKey.has(threadKey)) continue;
    rowsByKey.set(threadKey, {
      ref: { environmentId: match.environmentId, threadId: match.threadId },
      title: match.environmentId,
      updatedAt: null,
      running: isRunning(threadKey, undefined),
      snippet: match.snippet,
    });
  }

  return [...rowsByKey.values()]
    .sort((left, right) => {
      if (left.running !== right.running) return left.running ? -1 : 1;
      const leftUpdated = left.updatedAt ?? "";
      const rightUpdated = right.updatedAt ?? "";
      if (leftUpdated === rightUpdated) return 0;
      return leftUpdated < rightUpdated ? 1 : -1;
    })
    .slice(0, limit);
}

/** Label helpers shared by the header, finder and spawn dialog. */
export function maestroThreadLabel(title: string): string {
  const trimmed = title.trim();
  return trimmed.length > 0 ? trimmed : "Maestro";
}
