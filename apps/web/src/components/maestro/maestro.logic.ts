/**
 * Maestro panel logic: dock state, width clamp, finder rows and agent prompts,
 * all testable without a DOM.
 */
import {
  MAESTRO_PROJECT_ID,
  MAESTRO_THREAD_TITLE,
  isListedThreadLineage,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2RunStatus,
  type ScopedThreadRef,
  type ThreadId,
} from "@kcode/contracts";
import type { EnvironmentConnectionPhase } from "@kcode/client-runtime/connection";
import type { EnvironmentThreadShell } from "@kcode/client-runtime/state/shell";
import {
  resolveThreadListStatus,
  type ThreadListStatusInput,
} from "@kcode/client-runtime/state/thread-status";
import { mSource, msg, part, plural } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";

/** Three-state dock persisted per window. */
const MAESTRO_DOCK_STATES = ["hidden", "collapsed", "expanded"] as const;
export type MaestroDockState = (typeof MAESTRO_DOCK_STATES)[number];

export const MAESTRO_DOCK_STORAGE_KEY = "kcode:maestro:state";
export const MAESTRO_DOCK_STORAGE_VERSION = 2;
export const MAESTRO_PANEL_WIDTH_STORAGE_KEY = "kcode:maestro:width";

export const MAESTRO_PANEL_DEFAULT_WIDTH = 400;
export const MAESTRO_PANEL_MIN_WIDTH = 320;
export const MAESTRO_PANEL_MAX_WIDTH = 560;
export const MAESTRO_PANEL_MAX_HEIGHT = 720;
/** Main content that keeps its own room even with the panel docked. */
const MAESTRO_PANEL_MIN_VIEWPORT_CONTENT = 360;

export const MAESTRO_PILL_SIZE = 36;
export const MAESTRO_VIEWPORT_MARGIN = 8;
export const MAESTRO_DRAG_THRESHOLD = 4;
/** Mirrors `--workspace-topbar-height` in apps/web/src/index.css. */
export const MAESTRO_TOP_INSET = 52;

export interface MaestroPillPosition {
  readonly x: number;
  readonly y: number;
}

export interface MaestroViewport {
  readonly width: number;
  readonly height: number;
}

export interface MaestroPanelFrame {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

function clampToViewport(
  value: number,
  extent: number,
  viewportExtent: number,
  minimum = MAESTRO_VIEWPORT_MARGIN,
): number {
  return Math.max(minimum, Math.min(value, viewportExtent - MAESTRO_VIEWPORT_MARGIN - extent));
}

/** Keeps the pill below the workspace top bar and on screen, without moving a position that fits. */
export function clampMaestroPillPosition(
  position: MaestroPillPosition,
  viewport: MaestroViewport,
): MaestroPillPosition {
  return {
    x: clampToViewport(position.x, MAESTRO_PILL_SIZE, viewport.width),
    y: clampToViewport(
      position.y,
      MAESTRO_PILL_SIZE,
      viewport.height,
      MAESTRO_TOP_INSET + MAESTRO_VIEWPORT_MARGIN,
    ),
  };
}

/** A press that moves more than the threshold is a drag, not a click. */
export function exceedsMaestroDragThreshold(
  start: MaestroPillPosition,
  current: MaestroPillPosition,
): boolean {
  return Math.hypot(current.x - start.x, current.y - start.y) > MAESTRO_DRAG_THRESHOLD;
}

/** Keeps a dragged panel fully on screen and below the workspace top bar. */
export function clampMaestroPanelPosition(
  position: MaestroPillPosition,
  size: { readonly width: number; readonly height: number },
  viewport: MaestroViewport,
): MaestroPillPosition {
  return {
    x: clampToViewport(position.x, size.width, viewport.width),
    y: clampToViewport(
      position.y,
      size.height,
      viewport.height,
      MAESTRO_TOP_INSET + MAESTRO_VIEWPORT_MARGIN,
    ),
  };
}

/** The compact panel fills the viewport height down to the top bar, capped in width and height. */
export function resolveMaestroCompactPanelSize(input: {
  readonly viewport: MaestroViewport;
  readonly width: number;
}): { readonly width: number; readonly height: number } {
  return {
    width: Math.min(input.width, input.viewport.width - 2 * MAESTRO_VIEWPORT_MARGIN),
    height: Math.max(
      0,
      Math.min(
        MAESTRO_PANEL_MAX_HEIGHT,
        input.viewport.height - MAESTRO_TOP_INSET - 2 * MAESTRO_VIEWPORT_MARGIN,
      ),
    ),
  };
}

const MAESTRO_DRAG_BLOCKER_SELECTOR = [
  "button",
  "a",
  "input",
  "textarea",
  "select",
  "label",
  '[role="button"]',
  '[role="menuitem"]',
  '[role="menu"]',
  '[role="combobox"]',
  '[contenteditable="true"]',
  "[data-maestro-no-drag]",
].join(", ");

/** A header press starts a panel drag unless it lands on a control inside the header. */
export function isMaestroHeaderDragTarget(target: EventTarget | null, header: Element): boolean {
  if (!(target instanceof Node)) return false;
  const element = target instanceof Element ? target : target.parentElement;
  if (element === null || !header.contains(element)) return false;
  const blocker = element.closest(MAESTRO_DRAG_BLOCKER_SELECTOR);
  return blocker === null || !header.contains(blocker);
}

/**
 * Maximized is 80% x 80% centered; a dragged panel stays where dropped; a moved pill
 * anchors the panel to its viewport half. All stay below the top bar.
 */
export function resolveMaestroPanelFrame(input: {
  readonly maximized: boolean;
  readonly viewport: MaestroViewport;
  readonly pillPosition: MaestroPillPosition | null;
  readonly panelPosition: MaestroPillPosition | null;
  readonly width: number;
}): MaestroPanelFrame | null {
  const { viewport } = input;
  const minimumTop = MAESTRO_TOP_INSET + MAESTRO_VIEWPORT_MARGIN;
  if (input.maximized) {
    const width = Math.round(viewport.width * 0.8);
    const height = Math.max(
      0,
      Math.min(
        Math.round(viewport.height * 0.8),
        viewport.height - MAESTRO_TOP_INSET - 2 * MAESTRO_VIEWPORT_MARGIN,
      ),
    );
    return {
      left: Math.round((viewport.width - width) / 2),
      top: Math.max(Math.round((viewport.height - height) / 2), minimumTop),
      width,
      height,
    };
  }
  const size = resolveMaestroCompactPanelSize({ viewport, width: input.width });
  if (input.panelPosition !== null) {
    const clamped = clampMaestroPanelPosition(input.panelPosition, size, viewport);
    return { left: clamped.x, top: clamped.y, ...size };
  }
  if (input.pillPosition === null) return null;

  const pill = clampMaestroPillPosition(input.pillPosition, viewport);
  const { width, height } = size;
  const pillCenterX = pill.x + MAESTRO_PILL_SIZE / 2;
  const pillCenterY = pill.y + MAESTRO_PILL_SIZE / 2;
  const anchoredLeft =
    pillCenterX > viewport.width / 2 ? pill.x + MAESTRO_PILL_SIZE - width : pill.x;
  const anchoredTop =
    pillCenterY > viewport.height / 2 ? pill.y + MAESTRO_PILL_SIZE - height : pill.y;
  return {
    left: clampToViewport(anchoredLeft, width, viewport.width),
    top: clampToViewport(anchoredTop, height, viewport.height, minimumTop),
    width,
    height,
  };
}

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

export interface MaestroEnsureRequest<T> {
  readonly key: string;
  readonly result: Promise<T>;
  /** The panel consumed this answer; a later run for the key must not replay it. */
  applied: boolean;
}

/**
 * Development StrictMode mounts the panel effect twice and cancels the first run, so its ensure
 * answer would be thrown away. The second run adopts the request already in flight for the same
 * key; a new environment or a retry changes the key and starts its own.
 */
export function adoptMaestroEnsure<T>(
  current: MaestroEnsureRequest<T> | null,
  key: string,
  start: () => Promise<T>,
): MaestroEnsureRequest<T> {
  return current !== null && current.key === key
    ? current
    : { key, result: start(), applied: false };
}

/** Where an ensure failed, tagged with the connection that carried it. */
export interface MaestroEnsureFailure {
  readonly environmentId: EnvironmentId;
  readonly generation: number;
}

export interface MaestroEnsureDecisionInput {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | null;
  readonly connectionPhase: EnvironmentConnectionPhase | undefined;
  readonly connectionGeneration: number;
  readonly failure: MaestroEnsureFailure | null;
  /** Bumped by the manual "Try again" button; a changed attempt starts a fresh ensure. */
  readonly attempt: number;
}

export type MaestroEnsureDecision =
  | { readonly kind: "ready" }
  | { readonly kind: "wait" }
  | { readonly kind: "error" }
  | { readonly kind: "ensure"; readonly key: string };

/**
 * A cold page load mounts the panel before its environment is connected, so the ensure has to
 * wait for a live connection instead of failing on it. A failure is retried once when the
 * environment comes back on a newer connection generation.
 */
export function resolveMaestroEnsureDecision(
  input: MaestroEnsureDecisionInput,
): MaestroEnsureDecision {
  if (input.threadRef !== null) return { kind: "ready" };
  const failedGeneration =
    input.failure?.environmentId === input.environmentId ? input.failure.generation : null;
  if (
    failedGeneration !== null &&
    input.connectionPhase === "connected" &&
    input.connectionGeneration > failedGeneration
  ) {
    return {
      kind: "ensure",
      key: `${input.environmentId}:reconnect:${input.connectionGeneration}`,
    };
  }
  if (failedGeneration !== null) return { kind: "error" };
  if (input.connectionPhase !== "connected") return { kind: "wait" };
  return { kind: "ensure", key: `${input.environmentId}:${input.attempt}` };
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

/** A new Maestro chat starts on the Maestro model setting, then the outgoing thread, then the default. */
export function resolveNewMaestroChatModel(input: {
  readonly configured: ModelSelection | null;
  readonly current: ModelSelection | null;
  readonly fallback: ModelSelection | null;
}): ModelSelection | null {
  return input.configured ?? input.current ?? input.fallback;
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

export interface MaestroChatEntry {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly updatedAt: string | null;
  readonly running: boolean;
}

export interface MaestroChatGroups {
  readonly recent: ReadonlyArray<MaestroChatEntry>;
  readonly inactive: ReadonlyArray<MaestroChatEntry>;
}

/** A chat unused for this long moves under the Inactive group. */
export const MAESTRO_CHAT_INACTIVE_AFTER_MS = 72 * 60 * 60 * 1000;

function maestroChatUpdatedAtMs(entry: MaestroChatEntry): number {
  if (entry.updatedAt === null) return 0;
  const parsed = Date.parse(entry.updatedAt);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function sortMaestroChatsNewestFirst(
  chats: ReadonlyArray<MaestroChatEntry>,
): ReadonlyArray<MaestroChatEntry> {
  return [...chats].sort((left, right) => {
    const delta = maestroChatUpdatedAtMs(right) - maestroChatUpdatedAtMs(left);
    return delta === 0 ? left.threadId.localeCompare(right.threadId) : delta;
  });
}

export function groupMaestroChats(input: {
  readonly chats: ReadonlyArray<MaestroChatEntry>;
  readonly nowMs: number;
}): MaestroChatGroups {
  const recent: MaestroChatEntry[] = [];
  const inactive: MaestroChatEntry[] = [];
  for (const chat of sortMaestroChatsNewestFirst(input.chats)) {
    const idleForMs = input.nowMs - maestroChatUpdatedAtMs(chat);
    if (chat.running || idleForMs < MAESTRO_CHAT_INACTIVE_AFTER_MS) {
      recent.push(chat);
    } else {
      inactive.push(chat);
    }
  }
  return { recent, inactive };
}

/** The newest chat left after one is archived, or null when the archive empties the list. */
export function selectNextMaestroConversation(
  chats: ReadonlyArray<MaestroChatEntry>,
  archivedThreadId: ThreadId,
): ThreadId | null {
  return (
    sortMaestroChatsNewestFirst(chats.filter((chat) => chat.threadId !== archivedThreadId))[0]
      ?.threadId ?? null
  );
}

export function maestroChatIsAvailable(
  chats: ReadonlyArray<MaestroChatEntry>,
  threadId: ThreadId,
): boolean {
  return chats.some((chat) => chat.threadId === threadId);
}

export function resolveMaestroChatTitle(
  title: string | null,
  resolve: MessageResolver = mSource,
): string {
  const trimmed = title?.trim() ?? "";
  if (trimmed.length === 0 || trimmed === MAESTRO_THREAD_TITLE) return resolve(msg("New chat"));
  return trimmed;
}

export type MaestroStatusThread = ThreadListStatusInput &
  Pick<EnvironmentThreadShell, "id" | "projectId" | "archivedAt" | "lineage">;

export interface MaestroThreadStatusSummary {
  readonly running: number;
  readonly waitingOnYou: number;
}

/** Running and attention counts across the user's listed threads, Maestro's own chats excluded. */
export function summarizeMaestroThreads(
  threads: ReadonlyArray<MaestroStatusThread>,
): MaestroThreadStatusSummary {
  let running = 0;
  let waitingOnYou = 0;
  for (const thread of threads) {
    if (thread.projectId === MAESTRO_PROJECT_ID || thread.archivedAt !== null) continue;
    if (!isListedThreadLineage(thread.lineage)) continue;
    const status = resolveThreadListStatus(thread);
    if (status === "approval" || status === "input" || status === "request") {
      waitingOnYou += 1;
    } else if (status === "working" || status === "preparing") {
      running += 1;
    }
  }
  return { running, waitingOnYou };
}

export function buildMaestroStatusSentence(
  status: MaestroThreadStatusSummary,
  resolve: MessageResolver = mSource,
): string {
  if (status.running === 0 && status.waitingOnYou === 0) {
    return resolve(msg("All quiet. What should we start?"));
  }
  if (status.running > 0 && status.waitingOnYou > 0) {
    return resolve(
      msg`${plural(
        { running: status.running },
        {
          one: part`${{ running: status.running }} thread running`,
          other: part`${{ running: status.running }} threads running`,
        },
      )}, ${{ waitingOnYou: status.waitingOnYou }} waiting on you.`,
    );
  }
  if (status.running > 0) {
    return resolve(
      msg`${plural(
        { running: status.running },
        {
          one: part`${{ running: status.running }} thread running`,
          other: part`${{ running: status.running }} threads running`,
        },
      )}.`,
    );
  }
  return resolve(
    msg`${plural(
      { waitingOnYou: status.waitingOnYou },
      {
        one: part`${{ waitingOnYou: status.waitingOnYou }} thread waiting on you`,
        other: part`${{ waitingOnYou: status.waitingOnYou }} threads waiting on you`,
      },
    )}.`,
  );
}

export function maestroGreeting(now: Date | number, resolve: MessageResolver = mSource): string {
  const hour = (typeof now === "number" ? new Date(now) : now).getHours();
  if (hour < 12) return resolve(msg("Morning."));
  if (hour < 18) return resolve(msg("Afternoon."));
  return resolve(msg("Evening."));
}

export type MaestroSuggestionId = "needs-you" | "running" | "start";

export interface MaestroSuggestion {
  readonly id: MaestroSuggestionId;
  readonly text: string;
}

/** Up to three chips, chosen from what the user's threads are doing. */
export function buildMaestroSuggestions(
  status: MaestroThreadStatusSummary,
): ReadonlyArray<MaestroSuggestion> {
  const suggestions: MaestroSuggestion[] = [];
  if (status.waitingOnYou > 0) {
    suggestions.push({ id: "needs-you", text: msg("What needs me right now?") });
  }
  if (status.running > 0) {
    suggestions.push({ id: "running", text: msg("How are my running threads doing?") });
  }
  suggestions.push({ id: "start", text: msg("Start a thread to…") });
  return suggestions;
}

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
  const target = title && title.length > 0 ? `${input.threadId} ("${title}")` : input.threadId;
  // oxlint-disable-next-line kcode/no-untranslated-copy -- agent prompt stays English by design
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
