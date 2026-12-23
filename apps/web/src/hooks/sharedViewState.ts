import type { AtomCommandResult } from "@kcode/client-runtime/state/runtime";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import { EnvironmentRpcUnavailableError } from "@kcode/client-runtime/rpc";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  AuthSettingsWriteScope,
  CLIENT_VIEW_STATE_KEYS,
  EnvironmentAuthorizationError,
  EnvironmentId,
  WS_METHODS,
  type ClientViewStateEntry,
  type ClientViewStateKey,
} from "@kcode/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { getMessages, msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { connectionAtomRuntime } from "../connection/runtime";
import { isElectron } from "../env";
import { isHostedStaticApp } from "../hostedPairing";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { primaryServerConfigAtom } from "../state/server";
import { environmentSession, readEnvironmentScopeDenied } from "../state/session";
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
import { parsePersistedState, useUiStateStore, type PersistedUiState } from "../uiStateStore";
import {
  decideSharedViewStateSnapshot,
  initialSharedViewState,
  isNonEmptySharedValue,
  isSharedIdCollectionKey,
  sameSharedValue,
  type SharedIdCollectionKey,
  type SharedViewStateAdoption,
  type SharedViewStateRevs,
  type SharedViewStateValueMap,
} from "./sharedViewState.logic";
import {
  emitSharedViewStateChange,
  registerSharedViewStateQueries,
  subscribeSharedViewStateChanges,
} from "./sharedViewStateBridge";
import {
  createSharedViewStateSession,
  type SharedViewStateSession,
} from "./sharedViewStateSession";
import { writeLocalStorageRaw } from "./useLocalStorage";
import { refreshTheme, THEME_STORAGE_KEY } from "./useTheme";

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

const isEnvironmentRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);
const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);

interface AdoptionFlags {
  readonly customThemes: boolean;
  readonly theme: boolean;
}

const NO_ADOPTION_FLAGS: AdoptionFlags = { customThemes: false, theme: false };

let activeSession: SharedViewStateSession | null = null;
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

function applyUiStateCollectionAdoption(key: UiStateCollectionKey, value: string | null): void {
  const parsed = parsePersistedState({ [key]: decodeJson(value) } as PersistedUiState);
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

function applyAdoption(envId: EnvironmentId, adoption: SharedViewStateAdoption): AdoptionFlags {
  const { key, value } = adoption;
  if (key === "theme" && value !== null && !isKnownThemePreference(value)) {
    deferredTheme = { envId, value };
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
  envId: EnvironmentId,
  adoptions: ReadonlyArray<SharedViewStateAdoption>,
): void {
  let customThemes = false;
  let theme = false;
  for (const adoption of adoptions) {
    const flags = applyAdoption(envId, adoption);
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
  writeStoredRevs(activeSession.envId, activeSession.state.revs);
  if (sameSharedValue("theme", value, readLocalSharedValue("theme"))) return;
  activeSession.adopt([{ key: "theme", value }]);
  emitSharedViewStateChange();
}

function reportRejectedWrite(result: Parameters<typeof squashAtomCommandFailure>[0]): void {
  void getMessages().then((m) => {
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Setting not saved")),
        description: thrownErrorMessage(error, m) ?? m(msg("Could not save. Try again.")),
      }),
    );
  });
}

function isConnectionWriteFailure(
  envId: EnvironmentId,
  result: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
): boolean {
  if (isAtomCommandOutcomeUnknown(result)) return true;
  const error = squashAtomCommandFailure(result);
  if (isEnvironmentRpcUnavailable(error)) return true;
  return (
    isEnvironmentAuthorizationError(error) &&
    !readEnvironmentScopeDenied(envId, AuthSettingsWriteScope)
  );
}

export function startSharedViewState(): () => void {
  registerSharedViewStateQueries({
    hasThemeSelection: hasSharedThemeSelection,
    shouldWriteAdoptedDefaultTheme,
  });
  if (typeof window === "undefined" || isHostedStaticApp()) return () => {};
  let stopped = false;
  let activeEnv: EnvironmentId | null = null;
  let releaseSessionState: (() => void) | null = null;
  let releaseSubscription: (() => void) | null = null;
  let unsubscribeEvents: (() => void) | null = null;

  const detach = () => {
    activeSession?.dispose();
    activeSession = null;
    unsubscribeEvents?.();
    unsubscribeEvents = null;
    releaseSubscription?.();
    releaseSubscription = null;
    releaseSessionState?.();
    releaseSessionState = null;
    activeEnv = null;
    deferredTheme = null;
    emitSharedViewStateChange();
  };

  const syncActive = () => {
    if (stopped) return;
    const envId = appAtomRegistry.get(primaryEnvironmentIdAtom);
    const config = appAtomRegistry.get(primaryServerConfigAtom);
    if (config === null && activeEnv !== null && envId === activeEnv) return;
    const capability = config?.environment.capabilities.clientViewState === true;
    const next = envId !== null && capability ? envId : null;
    if (next === activeEnv) return;
    detach();
    if (next === null) return;
    activeEnv = next;
    releaseSessionState = appAtomRegistry.mount(environmentSession.sessionStateAtom(next));
    const session = createSharedViewStateSession({
      envId: next,
      initialState: initialSharedViewState(readStoredRevs(next)),
      isDesktop: isElectron,
      readLocal: readLocalSharedValue,
      readAllLocal: readLocalValues,
      canWrite: () => !readEnvironmentScopeDenied(next, AuthSettingsWriteScope),
      applyAdoptions: (adoptions) => applyAdoptions(next, adoptions),
      onRevs: (revs) => {
        if (deferredTheme !== null && deferredTheme.envId === next) {
          const { theme: _theme, ...persisted } = revs;
          writeStoredRevs(next, persisted);
          return;
        }
        writeStoredRevs(next, revs);
      },
      onThemeChanged: () => {
        deferredTheme = null;
      },
      emitChange: emitSharedViewStateChange,
      write: ({ key, value, onlyIfMissing }) =>
        runAtomCommand(
          appAtomRegistry,
          clientViewStateSetCommand,
          {
            environmentId: next,
            input: {
              key,
              value,
              ...(onlyIfMissing === true ? { onlyIfMissing: true } : {}),
            },
          },
          { reportFailure: false, reportDefect: false },
        ),
      scheduleTimer: (callback, delayMs) => window.setTimeout(callback, delayMs),
      clearTimer: (handle) => window.clearTimeout(handle),
      isConnectionFailure: (result) => isConnectionWriteFailure(next, result),
      onWriteFailure: (key, phase) => {
        console.debug(
          phase === "seed" ? "[CLIENT_VIEW_STATE] seed failed" : "[CLIENT_VIEW_STATE] write failed",
          { key },
        );
      },
      onRejectedWrite: reportRejectedWrite,
    });
    activeSession = session;
    const eventAtom = clientViewStateSubscription({ environmentId: next, input: {} });
    releaseSubscription = appAtomRegistry.mount(eventAtom);
    unsubscribeEvents = appAtomRegistry.subscribe(
      eventAtom,
      (result) => {
        if (activeSession !== session) return;
        const event = AsyncResult.getOrElse(result, () => null);
        if (event !== null) session.handleEvent(event);
      },
      { immediate: true },
    );
  };

  const unsubscribeChanges = subscribeSharedViewStateChanges((key) => {
    activeSession?.recordLocalChange(key);
  });
  const unsubscribeCustomThemes = subscribeToCustomThemes(retryDeferredTheme);
  const onPageHide = () => {
    activeSession?.flushAll();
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
  const envId = EnvironmentId.make("shared-view-state-test");
  const decision = decideSharedViewStateSnapshot({
    state: initialSharedViewState(),
    entries,
    local: readLocalValues(),
    isDesktop: false,
  });
  applyAdoptions(envId, decision.adoptions);
}
