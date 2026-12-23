import {
  buildProjectGroups,
  selectProjectGroupingSettings,
} from "@kcode/client-runtime/state/project-grouping";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@kcode/client-runtime/state/runtime";
import {
  CLIENT_VIEW_STATE_KEYS,
  EnvironmentId,
  WS_METHODS,
  type ClientViewStateEntry,
  type ClientViewStateEvent,
  type ClientViewStateKey,
} from "@kcode/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Stream from "effect/Stream";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { isElectron } from "../env";
import { isHostedStaticApp } from "../hostedPairing";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { environmentProjects } from "../state/projects";
import { primaryServerConfigAtom } from "../state/server";
import {
  applySharedCustomThemes,
  CUSTOM_THEMES_STORAGE_KEY,
  invalidateCustomThemes,
  isKnownThemePreference,
  subscribeToCustomThemes,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
} from "../themePalette";
import {
  legacyProjectCwdPreferenceKey,
  parsePersistedState,
  useUiStateStore,
  type PersistedUiState,
} from "../uiStateStore";
import {
  decideSharedViewStateChanged,
  decideSharedViewStateSnapshot,
  initialSharedViewState,
  isNonEmptySharedValue,
  isSharedIdCollectionKey,
  preserveUnknownSharedIds,
  sameSharedValue,
  type SharedIdCollectionKey,
  type SharedViewStateAdoption,
  type SharedViewStateDecisionState,
  type SharedViewStateRevs,
  type SharedViewStateValueMap,
} from "./sharedViewState.logic";
import {
  emitSharedViewStateChange,
  registerSharedViewStateQueries,
  subscribeSharedViewStateChanges,
} from "./sharedViewStateBridge";
import { writeLocalStorageRaw } from "./useLocalStorage";
import { getClientSettings } from "./useSettings";
import { refreshTheme, THEME_STORAGE_KEY } from "./useTheme";

const WRITE_DEBOUNCE_MS = 400;
const REVS_STORAGE_KEY_PREFIX = "kcode:client-view-state-revs:v1:";

const STORAGE_KEYS: Readonly<Record<ClientViewStateKey, string | null>> = {
  customThemes: CUSTOM_THEMES_STORAGE_KEY,
  theme: THEME_STORAGE_KEY,
  themeAppearanceMode: THEME_APPEARANCE_MODE_STORAGE_KEY,
  themeFollowSystem: THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  themeHalves: THEME_HALVES_STORAGE_KEY,
  projectExpandedById: null,
  projectOrder: null,
  sidebarProjectScopeKeys: null,
  sidebarExcludedEnvironmentIds: null,
  suitesExpanded: "kcode:sidebar:suites-expanded",
  suitesSectionCollapsed: "kcode:sidebar:suites-section-collapsed",
  threadsSectionCollapsed: "kcode:sidebar:threads-section-collapsed",
  settledExpanded: "kcode:sidebar:settled-expanded",
  snoozedExpanded: "kcode:sidebar:snoozed-expanded",
};

const THEME_SELECTION_KEYS = [
  "theme",
  "themeAppearanceMode",
  "themeFollowSystem",
  "themeHalves",
] as const satisfies ReadonlyArray<ClientViewStateKey>;

type UiStateCollectionKey = SharedIdCollectionKey;

const clientViewStateSubscription = createEnvironmentRpcSubscriptionAtomFamily(
  connectionAtomRuntime,
  {
    label: "web-client-view-state",
    tag: WS_METHODS.subscribeClientViewState,
    idleTtlMs: 0,
    transform: (stream) => stream.pipe(Stream.rechunk(1)),
  },
);

const clientViewStateSetCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web-client-view-state:set",
  tag: WS_METHODS.clientViewStateSet,
  concurrency: {
    mode: "serial",
    key: ({ environmentId, input }) => `${environmentId}:${input.key}`,
  },
});

interface ActiveSession {
  readonly envId: EnvironmentId;
  state: SharedViewStateDecisionState;
  readonly timers: Map<ClientViewStateKey, number>;
  adopting: boolean;
}

interface AdoptionFlags {
  readonly customThemes: boolean;
  readonly theme: boolean;
}

const NO_ADOPTION_FLAGS: AdoptionFlags = { customThemes: false, theme: false };

let activeSession: ActiveSession | null = null;
let deferredTheme: { readonly envId: EnvironmentId; readonly value: string } | null = null;

function hasSharedThemeSelection(): boolean {
  const session = activeSession;
  if (session === null || !session.state.snapshotReceived) return false;
  return THEME_SELECTION_KEYS.some(
    (key) =>
      Object.hasOwn(session.state.serverValues, key) &&
      isNonEmptySharedValue(session.state.serverValues[key]),
  );
}

function shouldWriteAdoptedDefaultTheme(): boolean {
  return (
    isElectron &&
    activeSession !== null &&
    activeSession.state.snapshotReceived &&
    !activeSession.adopting
  );
}

function readStoredString(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function revsStorageKey(envId: string): string {
  return `${REVS_STORAGE_KEY_PREFIX}${envId}`;
}

function readStoredRevs(envId: EnvironmentId): SharedViewStateRevs {
  const raw = readStoredString(revsStorageKey(envId));
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const revs: SharedViewStateRevs = {};
    for (const key of CLIENT_VIEW_STATE_KEYS) {
      const value = (parsed as Record<string, unknown>)[key];
      if (typeof value === "number" && Number.isFinite(value)) revs[key] = value;
    }
    return revs;
  } catch {
    return {};
  }
}

function writeStoredRevs(envId: EnvironmentId, revs: SharedViewStateRevs): void {
  if (typeof window === "undefined") return;
  const storageKey = revsStorageKey(envId);
  const next = JSON.stringify(revs);
  try {
    if (Object.keys(revs).length === 0) window.localStorage.removeItem(storageKey);
    else window.localStorage.setItem(storageKey, next);
  } catch {}
}

function serializeUiStateField(key: UiStateCollectionKey): string | null {
  const state = useUiStateStore.getState();
  switch (key) {
    case "projectExpandedById":
      return Object.keys(state.projectExpandedById).length > 0
        ? JSON.stringify(state.projectExpandedById)
        : null;
    case "projectOrder":
      return state.projectOrder.length > 0 ? JSON.stringify(state.projectOrder) : null;
    case "sidebarProjectScopeKeys":
      return state.sidebarProjectScopeKeys.length > 0
        ? JSON.stringify(state.sidebarProjectScopeKeys)
        : null;
    case "sidebarExcludedEnvironmentIds":
      return state.sidebarExcludedEnvironmentIds.length > 0
        ? JSON.stringify(state.sidebarExcludedEnvironmentIds)
        : null;
  }
}

function readLocalSharedValue(key: ClientViewStateKey): string | null {
  if (
    key === "projectExpandedById" ||
    key === "projectOrder" ||
    key === "sidebarProjectScopeKeys" ||
    key === "sidebarExcludedEnvironmentIds"
  ) {
    return serializeUiStateField(key);
  }
  const storageKey = STORAGE_KEYS[key];
  return storageKey === null ? null : readStoredString(storageKey);
}

function readLocalValues(): SharedViewStateValueMap {
  const values: SharedViewStateValueMap = {};
  for (const key of CLIENT_VIEW_STATE_KEYS) values[key] = readLocalSharedValue(key);
  return values;
}

function decodeJson(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function loadedProjectIds(): ReadonlySet<string> {
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const ids = new Set<string>();
  const groups = buildProjectGroups({
    projects,
    settings: selectProjectGroupingSettings(getClientSettings()),
    preferredEnvironmentId: appAtomRegistry.get(primaryEnvironmentIdAtom),
  });
  for (const group of groups) {
    ids.add(group.key);
    for (const member of group.members) ids.add(member.physicalProjectKey);
  }
  for (const project of projects) {
    ids.add(`${project.environmentId}:${project.id}`);
    ids.add(legacyProjectCwdPreferenceKey(project.workspaceRoot));
  }
  return ids;
}

function loadedIdsForCollection(key: SharedIdCollectionKey): ReadonlySet<string> {
  if (key === "sidebarExcludedEnvironmentIds") {
    return new Set(appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.keys());
  }
  return loadedProjectIds();
}

function applyUiStateCollectionAdoption(key: UiStateCollectionKey, value: string | null): void {
  let nextValue = value;
  if (nextValue !== null) {
    nextValue = preserveUnknownSharedIds({
      key,
      localValue: nextValue,
      serverValue: readLocalSharedValue(key),
      knownIds: loadedIdsForCollection(key),
    });
  }
  const parsed = parsePersistedState({ [key]: decodeJson(nextValue) } as PersistedUiState);
  switch (key) {
    case "projectExpandedById":
      useUiStateStore.setState({ projectExpandedById: parsed.projectExpandedById });
      return;
    case "projectOrder":
      useUiStateStore.setState({ projectOrder: parsed.projectOrder });
      return;
    case "sidebarProjectScopeKeys":
      useUiStateStore.setState({
        sidebarProjectScopeKeys: parsed.sidebarProjectScopeKeys,
      });
      return;
    case "sidebarExcludedEnvironmentIds":
      useUiStateStore.setState({
        sidebarExcludedEnvironmentIds: parsed.sidebarExcludedEnvironmentIds,
      });
      return;
  }
}

function applyAdoption(session: ActiveSession, adoption: SharedViewStateAdoption): AdoptionFlags {
  const { key, value } = adoption;
  if (key === "theme" && value !== null && !isKnownThemePreference(value)) {
    deferredTheme = { envId: session.envId, value };
    return NO_ADOPTION_FLAGS;
  }
  if (isSharedIdCollectionKey(key)) {
    applyUiStateCollectionAdoption(key, value);
    return NO_ADOPTION_FLAGS;
  }
  const storageKey = STORAGE_KEYS[key];
  if (storageKey === null) return NO_ADOPTION_FLAGS;
  if (key === "customThemes") {
    applySharedCustomThemes(value);
    return { customThemes: true, theme: false };
  }
  writeLocalStorageRaw(storageKey, value);
  if (
    key === "theme" ||
    key === "themeAppearanceMode" ||
    key === "themeFollowSystem" ||
    key === "themeHalves"
  ) {
    return { customThemes: false, theme: true };
  }
  return NO_ADOPTION_FLAGS;
}

function applyAdoptions(
  session: ActiveSession,
  adoptions: ReadonlyArray<SharedViewStateAdoption>,
): void {
  let customThemes = false;
  let theme = false;
  for (const adoption of adoptions) {
    const flags = applyAdoption(session, adoption);
    customThemes ||= flags.customThemes;
    theme ||= flags.theme;
  }
  if (theme || customThemes) refreshTheme({ preservePreview: true });
  if (customThemes) invalidateCustomThemes();
}

function retryDeferredTheme(): void {
  if (deferredTheme === null || activeSession === null) return;
  if (deferredTheme.envId !== activeSession.envId) return;
  if (!activeSession.state.snapshotReceived) return;
  if (Object.hasOwn(activeSession.state.pending, "theme")) return;
  if (!isKnownThemePreference(deferredTheme.value)) return;
  const { value } = deferredTheme;
  deferredTheme = null;
  if (sameSharedValue("theme", value, readLocalSharedValue("theme"))) return;
  activeSession.adopting = true;
  applyAdoptions(activeSession, [{ key: "theme", value }]);
  activeSession.adopting = false;
  emitSharedViewStateChange();
}

function cancelTimer(session: ActiveSession, key: ClientViewStateKey): void {
  const timer = session.timers.get(key);
  if (timer === undefined) return;
  window.clearTimeout(timer);
  session.timers.delete(key);
}

function valueMatchesServer(
  state: SharedViewStateDecisionState,
  key: ClientViewStateKey,
  value: string | null,
): boolean {
  const serverValue = Object.hasOwn(state.serverValues, key)
    ? (state.serverValues[key] ?? null)
    : null;
  return sameSharedValue(key, value, serverValue);
}

function scheduleWrite(session: ActiveSession, key: ClientViewStateKey, delayMs: number): void {
  cancelTimer(session, key);
  const timer = window.setTimeout(() => {
    session.timers.delete(key);
    void flushWrite(session, key);
  }, delayMs);
  session.timers.set(key, timer);
}

function valueForWrite(
  state: SharedViewStateDecisionState,
  key: ClientViewStateKey,
  value: string | null,
): string | null {
  if (!isSharedIdCollectionKey(key)) return value;
  const serverValue = Object.hasOwn(state.serverValues, key)
    ? (state.serverValues[key] ?? null)
    : null;
  return preserveUnknownSharedIds({
    key,
    localValue: value,
    serverValue,
    knownIds: loadedIdsForCollection(key),
  });
}

function recordLocalChange(session: ActiveSession, key: ClientViewStateKey): void {
  if (key === "theme") deferredTheme = null;
  const state = session.state;
  const value = valueForWrite(state, key, readLocalSharedValue(key));
  if (state.snapshotReceived && valueMatchesServer(state, key, value)) {
    if (Object.hasOwn(state.pending, key)) {
      cancelTimer(session, key);
      const pending = { ...state.pending };
      delete pending[key];
      session.state = { ...state, pending };
    }
    return;
  }
  session.state = { ...state, pending: { ...state.pending, [key]: value } };
  if (session.state.snapshotReceived) scheduleWrite(session, key, WRITE_DEBOUNCE_MS);
}

function applyOwnWriteResult(
  session: ActiveSession,
  key: ClientViewStateKey,
  sentValue: string | null,
  entry: ClientViewStateEntry,
): void {
  const state = session.state;
  const lastSeen = state.revs[key];
  const acceptRev = lastSeen === undefined || entry.rev >= lastSeen;
  const revs = acceptRev ? { ...state.revs, [key]: entry.rev } : state.revs;
  const serverValues = acceptRev
    ? { ...state.serverValues, [key]: entry.value }
    : state.serverValues;
  const pending = { ...state.pending };
  let pendingCleared = false;
  if (Object.hasOwn(pending, key) && pending[key] === sentValue) {
    delete pending[key];
    pendingCleared = true;
  }
  session.state = { ...state, revs, serverValues, pending };
  if (acceptRev) writeStoredRevs(session.envId, revs);
  if (pendingCleared) cancelTimer(session, key);
  if (key === "theme") deferredTheme = null;
  if (
    acceptRev &&
    !Object.hasOwn(pending, key) &&
    !sameSharedValue(key, entry.value, readLocalSharedValue(key))
  ) {
    session.adopting = true;
    applyAdoptions(session, [{ key, value: entry.value }]);
    session.adopting = false;
    emitSharedViewStateChange();
  }
}

async function flushWrite(session: ActiveSession, key: ClientViewStateKey): Promise<void> {
  if (activeSession !== session || !session.state.snapshotReceived) return;
  if (!Object.hasOwn(session.state.pending, key)) return;
  const value = valueForWrite(session.state, key, session.state.pending[key] ?? null);
  if (value !== (session.state.pending[key] ?? null)) {
    session.state = {
      ...session.state,
      pending: { ...session.state.pending, [key]: value },
    };
  }
  if (valueMatchesServer(session.state, key, value)) {
    const pending = { ...session.state.pending };
    delete pending[key];
    session.state = { ...session.state, pending };
    return;
  }
  const result = await runAtomCommand(
    appAtomRegistry,
    clientViewStateSetCommand,
    { environmentId: session.envId, input: { key, value } },
    { reportFailure: false, reportDefect: false },
  );
  if (activeSession !== session) return;
  if (result._tag === "Success") {
    applyOwnWriteResult(session, key, value, result.value.entry);
  } else if (!isAtomCommandInterrupted(result)) {
    console.debug("[CLIENT_VIEW_STATE] write failed", { key });
  }
}

async function sendSeed(
  session: ActiveSession,
  key: ClientViewStateKey,
  value: string | null,
): Promise<void> {
  const result = await runAtomCommand(
    appAtomRegistry,
    clientViewStateSetCommand,
    { environmentId: session.envId, input: { key, value, onlyIfMissing: true } },
    { reportFailure: false, reportDefect: false },
  );
  if (activeSession !== session) return;
  if (result._tag === "Success") {
    applyOwnWriteResult(session, key, null, result.value.entry);
  } else if (!isAtomCommandInterrupted(result)) {
    console.debug("[CLIENT_VIEW_STATE] seed failed", { key });
  }
}

function handleEvent(session: ActiveSession, event: ClientViewStateEvent): void {
  if (event.type === "snapshot") {
    deferredTheme = null;
    const decision = decideSharedViewStateSnapshot({
      state: session.state,
      entries: event.entries,
      local: readLocalValues(),
      isDesktop: isElectron,
    });
    session.state = decision.state;
    writeStoredRevs(session.envId, decision.state.revs);
    session.adopting = true;
    applyAdoptions(session, decision.adoptions);
    session.adopting = false;
    for (const write of decision.writes) {
      if (write.onlyIfMissing === true) void sendSeed(session, write.key, write.value);
      else scheduleWrite(session, write.key, WRITE_DEBOUNCE_MS);
    }
    emitSharedViewStateChange();
    return;
  }

  const previous = session.state;
  const decision = decideSharedViewStateChanged({
    state: previous,
    entry: event.entry,
    local: readLocalValues(),
  });
  if (decision.state === previous) return;
  session.state = decision.state;
  writeStoredRevs(session.envId, decision.state.revs);
  if (event.entry.key === "theme") deferredTheme = null;
  if (
    Object.hasOwn(previous.pending, event.entry.key) &&
    !Object.hasOwn(decision.state.pending, event.entry.key)
  ) {
    cancelTimer(session, event.entry.key);
  }
  if (decision.adoption !== null) {
    session.adopting = true;
    applyAdoptions(session, [decision.adoption]);
    session.adopting = false;
  }
  emitSharedViewStateChange();
}

function flushAll(session: ActiveSession): void {
  if (!session.state.snapshotReceived) return;
  for (const key of CLIENT_VIEW_STATE_KEYS) {
    if (!Object.hasOwn(session.state.pending, key)) continue;
    cancelTimer(session, key);
    void flushWrite(session, key);
  }
}

export function startSharedViewState(): () => void {
  registerSharedViewStateQueries({
    hasThemeSelection: hasSharedThemeSelection,
    shouldWriteAdoptedDefaultTheme,
  });
  if (typeof window === "undefined" || isHostedStaticApp()) return () => {};
  let stopped = false;
  let activeEnv: EnvironmentId | null = null;
  let releaseSubscription: (() => void) | null = null;
  let unsubscribeEvents: (() => void) | null = null;

  const detach = () => {
    if (activeSession !== null) {
      for (const timer of activeSession.timers.values()) window.clearTimeout(timer);
      activeSession.timers.clear();
      activeSession = null;
    }
    unsubscribeEvents?.();
    unsubscribeEvents = null;
    releaseSubscription?.();
    releaseSubscription = null;
    activeEnv = null;
    deferredTheme = null;
    emitSharedViewStateChange();
  };

  const syncActive = () => {
    if (stopped) return;
    const envId = appAtomRegistry.get(primaryEnvironmentIdAtom);
    const capability =
      appAtomRegistry.get(primaryServerConfigAtom)?.environment.capabilities.clientViewState ===
      true;
    const next = envId !== null && capability ? envId : null;
    if (next === activeEnv) return;
    detach();
    if (next === null) return;
    activeEnv = next;
    const session: ActiveSession = {
      envId: next,
      state: initialSharedViewState(readStoredRevs(next)),
      timers: new Map(),
      adopting: false,
    };
    activeSession = session;
    const eventAtom = clientViewStateSubscription({ environmentId: next, input: {} });
    releaseSubscription = appAtomRegistry.mount(eventAtom);
    unsubscribeEvents = appAtomRegistry.subscribe(
      eventAtom,
      (result) => {
        if (activeSession !== session) return;
        const event = AsyncResult.getOrElse(result, () => null);
        if (event !== null) handleEvent(session, event);
      },
      { immediate: true },
    );
  };

  const unsubscribeChanges = subscribeSharedViewStateChanges((key) => {
    if (activeSession === null) return;
    recordLocalChange(activeSession, key);
  });
  const unsubscribeCustomThemes = subscribeToCustomThemes(retryDeferredTheme);
  const onPageHide = () => {
    if (activeSession !== null) flushAll(activeSession);
  };
  window.addEventListener("pagehide", onPageHide);

  const unsubscribePrimary = appAtomRegistry.subscribe(
    primaryEnvironmentIdAtom,
    () => syncActive(),
    { immediate: true },
  );
  const unsubscribeConfig = appAtomRegistry.subscribe(primaryServerConfigAtom, () => syncActive(), {
    immediate: true,
  });
  syncActive();

  return () => {
    stopped = true;
    window.removeEventListener("pagehide", onPageHide);
    unsubscribeChanges();
    unsubscribeCustomThemes();
    unsubscribePrimary();
    unsubscribeConfig();
    detach();
  };
}

export function __applySharedViewStateSnapshotForTests(
  entries: ReadonlyArray<ClientViewStateEntry>,
): void {
  const session: ActiveSession = {
    envId: EnvironmentId.make("shared-view-state-test"),
    state: initialSharedViewState(),
    timers: new Map(),
    adopting: false,
  };
  const decision = decideSharedViewStateSnapshot({
    state: session.state,
    entries,
    local: readLocalValues(),
    isDesktop: false,
  });
  session.state = decision.state;
  session.adopting = true;
  applyAdoptions(session, decision.adoptions);
  session.adopting = false;
}
