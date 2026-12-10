/**
 * Maestro dock state: geometry, the per-window selection and the last open chat
 * per environment persist; the thread itself is durable server state, so the
 * panel falls back to `ensureMaestro` when that chat is gone.
 */
import type { EnvironmentId, ScopedThreadRef } from "@kcode/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import {
  MAESTRO_DOCK_STORAGE_KEY,
  MAESTRO_DOCK_STORAGE_VERSION,
  type MaestroDockAction,
  type MaestroDockState,
  type MaestroPillPosition,
  resolveMaestroDockState,
} from "./components/maestro/maestro.logic";
import { resolveStorage } from "./lib/storage";

export interface MaestroStore {
  readonly dockState: MaestroDockState;
  /** Environment whose Maestro conversation the panel is talking to. */
  readonly activeEnvironmentId: EnvironmentId | null;
  /** The last open chat per environment, remembered across reloads. */
  readonly threadRefByEnvironment: Readonly<Record<string, ScopedThreadRef>>;
  /** Top-left of the dragged pill, or null for the default top-right placement. */
  readonly pillPosition: MaestroPillPosition | null;
  /** Top-left of the dragged panel, or null to follow the pill or the default placement. */
  readonly panelPosition: MaestroPillPosition | null;
  /** Whether the panel is living in its own window. A per-tab fact, not persisted. */
  readonly poppedOut: boolean;
  /** Whether Home embeds Maestro. A per-tab fact, not persisted. */
  readonly homeEmbedded: boolean;

  readonly applyDockAction: (action: MaestroDockAction) => void;
  readonly setDockState: (state: MaestroDockState) => void;
  readonly setActiveEnvironmentId: (environmentId: EnvironmentId | null) => void;
  readonly setThreadRef: (ref: ScopedThreadRef) => void;
  readonly clearThreadRef: (environmentId: EnvironmentId) => void;
  readonly setPillPosition: (position: MaestroPillPosition | null) => void;
  readonly setPanelPosition: (position: MaestroPillPosition | null) => void;
  readonly setPoppedOut: (poppedOut: boolean) => void;
  readonly setHomeEmbedded: (homeEmbedded: boolean) => void;
}

export const useMaestroStore = create<MaestroStore>()(
  persist(
    (set) => ({
      // Hidden on a fresh install: an orchestrator panel that appears over the
      // conversation uninvited is the sort of chrome people turn off first.
      // Maestro is always present: the collapsed pill is the default dock
      // state so the orchestrator is one click away on every screen.
      dockState: "collapsed",
      activeEnvironmentId: null,
      threadRefByEnvironment: {},
      pillPosition: null,
      panelPosition: null,
      poppedOut: false,
      homeEmbedded: false,
      applyDockAction: (action) =>
        set((state) => ({ dockState: resolveMaestroDockState(state.dockState, action) })),
      setDockState: (dockState) => set({ dockState }),
      setActiveEnvironmentId: (activeEnvironmentId) => set({ activeEnvironmentId }),
      setThreadRef: (ref) =>
        set((state) => ({
          threadRefByEnvironment: {
            ...state.threadRefByEnvironment,
            [ref.environmentId]: ref,
          },
        })),
      clearThreadRef: (environmentId) =>
        set((state) => {
          if (!(environmentId in state.threadRefByEnvironment)) return state;
          const next = { ...state.threadRefByEnvironment };
          delete next[environmentId];
          return { threadRefByEnvironment: next };
        }),
      setPillPosition: (pillPosition) => set({ pillPosition }),
      setPanelPosition: (panelPosition) => set({ panelPosition }),
      setPoppedOut: (poppedOut) => set({ poppedOut }),
      setHomeEmbedded: (homeEmbedded) => set({ homeEmbedded }),
    }),
    {
      name: MAESTRO_DOCK_STORAGE_KEY,
      version: MAESTRO_DOCK_STORAGE_VERSION,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({
        dockState: state.dockState,
        activeEnvironmentId: state.activeEnvironmentId,
        threadRefByEnvironment: state.threadRefByEnvironment,
        pillPosition: state.pillPosition,
        panelPosition: state.panelPosition,
      }),
      migrate: (persistedState, version) => {
        const persisted = (persistedState ?? {}) as Partial<MaestroStore>;
        return {
          ...persisted,
          threadRefByEnvironment: version >= 2 ? (persisted.threadRefByEnvironment ?? {}) : {},
        } as MaestroStore;
      },
    },
  ),
);

/**
 * Imperative entry points for surfaces that are not the dock itself: the
 * `maestro.toggle` keybinding and the command palette. Both live outside the
 * store's React tree, so they read and write through the vanilla API.
 */
export function toggleMaestroDock(): void {
  useMaestroStore.getState().applyDockAction("toggle");
}

export function showMaestroDock(): void {
  useMaestroStore.getState().applyDockAction("expand");
}

export function hideMaestroDock(): void {
  useMaestroStore.getState().applyDockAction("hide");
}
