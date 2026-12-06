/**
 * Maestro dock state.
 *
 * Only geometry and the per-window selection persist; the Maestro thread
 * itself is durable server state (a normal thread in the reserved Maestro
 * project), so it is never stored here as truth — the panel re-asks the
 * server with `ensureMaestro` and caches the answer for the session.
 */
import type { EnvironmentId, ScopedThreadRef } from "@kcode/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import {
  MAESTRO_DOCK_STORAGE_KEY,
  MAESTRO_DOCK_STORAGE_VERSION,
  type MaestroDockAction,
  type MaestroDockState,
  resolveMaestroDockState,
} from "./components/maestro/maestro.logic";
import { resolveStorage } from "./lib/storage";

export interface MaestroStore {
  readonly dockState: MaestroDockState;
  /** Environment whose Maestro conversation the panel is talking to. */
  readonly activeEnvironmentId: EnvironmentId | null;
  /** Session cache of `ensureMaestro` results, keyed by environment. */
  readonly threadRefByEnvironment: Readonly<Record<string, ScopedThreadRef>>;

  readonly applyDockAction: (action: MaestroDockAction) => void;
  readonly setDockState: (state: MaestroDockState) => void;
  readonly setActiveEnvironmentId: (environmentId: EnvironmentId | null) => void;
  readonly setThreadRef: (ref: ScopedThreadRef) => void;
  readonly clearThreadRef: (environmentId: EnvironmentId) => void;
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
      }),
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
