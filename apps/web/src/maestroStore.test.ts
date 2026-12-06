import type { EnvironmentId, ThreadId } from "@kcode/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  MAESTRO_DOCK_STORAGE_KEY,
  MAESTRO_DOCK_STORAGE_VERSION,
} from "./components/maestro/maestro.logic";

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

function stubBrowserStorage(): Storage {
  const localStorage = createLocalStorageStub();
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("window", { localStorage } as Window & typeof globalThis);
  return localStorage;
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
});

const env = "env-local" as EnvironmentId;

describe("maestro dock store", () => {
  it("starts as the pill, toggles to the panel and collapses back", async () => {
    stubBrowserStorage();
    const { useMaestroStore } = await import("./maestroStore");

    expect(useMaestroStore.getState().dockState).toBe("collapsed");

    useMaestroStore.getState().applyDockAction("toggle");
    expect(useMaestroStore.getState().dockState).toBe("expanded");

    useMaestroStore.getState().applyDockAction("toggle");
    expect(useMaestroStore.getState().dockState).toBe("collapsed");

    useMaestroStore.getState().applyDockAction("expand");
    expect(useMaestroStore.getState().dockState).toBe("expanded");

    useMaestroStore.getState().applyDockAction("hide");
    expect(useMaestroStore.getState().dockState).toBe("hidden");
  });

  it("persists the dock state and the selected environment", async () => {
    const localStorage = stubBrowserStorage();
    const first = await import("./maestroStore");

    first.useMaestroStore.getState().applyDockAction("expand");
    first.useMaestroStore.getState().setActiveEnvironmentId(env);

    const persisted = localStorage.getItem(MAESTRO_DOCK_STORAGE_KEY);
    expect(persisted).not.toBeNull();
    expect(JSON.parse(persisted ?? "{}").state).toMatchObject({
      dockState: "expanded",
      activeEnvironmentId: env,
    });

    // A fresh module instance is what a reload looks like: state comes back.
    vi.resetModules();
    const second = await import("./maestroStore");
    expect(second.useMaestroStore.getState().dockState).toBe("expanded");
    expect(second.useMaestroStore.getState().activeEnvironmentId).toBe(env);
  });

  it("remembers the last open chat per environment across reloads", async () => {
    const localStorage = stubBrowserStorage();
    const first = await import("./maestroStore");
    const ref = { environmentId: env, threadId: "thread-maestro" as ThreadId };

    first.useMaestroStore.getState().setThreadRef(ref);
    expect(first.useMaestroStore.getState().threadRefByEnvironment[env]).toEqual(ref);

    const persisted = JSON.parse(localStorage.getItem(MAESTRO_DOCK_STORAGE_KEY) ?? "{}");
    expect(persisted.version).toBe(MAESTRO_DOCK_STORAGE_VERSION);
    expect(persisted.state.threadRefByEnvironment[env]).toEqual(ref);

    vi.resetModules();
    const second = await import("./maestroStore");
    expect(second.useMaestroStore.getState().threadRefByEnvironment[env]).toEqual(ref);

    second.useMaestroStore.getState().clearThreadRef(env);
    expect(second.useMaestroStore.getState().threadRefByEnvironment[env]).toBeUndefined();
  });

  it("migrates a stored v1 dock state without a chat cache", async () => {
    const localStorage = stubBrowserStorage();
    localStorage.setItem(
      MAESTRO_DOCK_STORAGE_KEY,
      JSON.stringify({
        state: { dockState: "expanded", activeEnvironmentId: env },
        version: 1,
      }),
    );
    const { useMaestroStore } = await import("./maestroStore");

    expect(useMaestroStore.getState().dockState).toBe("expanded");
    expect(useMaestroStore.getState().activeEnvironmentId).toBe(env);
    expect(useMaestroStore.getState().threadRefByEnvironment).toEqual({});
  });

  it("exposes imperative toggles for the keybinding and command palette", async () => {
    stubBrowserStorage();
    const { toggleMaestroDock, showMaestroDock, hideMaestroDock, useMaestroStore } =
      await import("./maestroStore");

    toggleMaestroDock();
    expect(useMaestroStore.getState().dockState).toBe("expanded");
    hideMaestroDock();
    expect(useMaestroStore.getState().dockState).toBe("hidden");
    showMaestroDock();
    expect(useMaestroStore.getState().dockState).toBe("expanded");
  });
});

describe("maestro dock extras", () => {
  it("persists the dragged pill position and brings it back on reload", async () => {
    const localStorage = stubBrowserStorage();
    const first = await import("./maestroStore");
    const position = { x: 120, y: 240 };

    first.useMaestroStore.getState().setPillPosition(position);

    const persisted = JSON.parse(localStorage.getItem(MAESTRO_DOCK_STORAGE_KEY) ?? "{}");
    expect(persisted.state.pillPosition).toEqual(position);

    vi.resetModules();
    const second = await import("./maestroStore");
    expect(second.useMaestroStore.getState().pillPosition).toEqual(position);
  });

  it("persists the dragged panel position and brings it back on reload", async () => {
    const localStorage = stubBrowserStorage();
    const first = await import("./maestroStore");
    const position = { x: 220, y: 90 };

    first.useMaestroStore.getState().setPanelPosition(position);

    const persisted = JSON.parse(localStorage.getItem(MAESTRO_DOCK_STORAGE_KEY) ?? "{}");
    expect(persisted.state.panelPosition).toEqual(position);
    expect(persisted.state).not.toHaveProperty("poppedOut");

    vi.resetModules();
    const second = await import("./maestroStore");
    expect(second.useMaestroStore.getState().panelPosition).toEqual(position);
  });

  it("keeps the popped-out flag out of storage", async () => {
    const localStorage = stubBrowserStorage();
    const first = await import("./maestroStore");

    first.useMaestroStore.getState().setPoppedOut(true);
    expect(first.useMaestroStore.getState().poppedOut).toBe(true);

    const persisted = JSON.parse(localStorage.getItem(MAESTRO_DOCK_STORAGE_KEY) ?? "{}");
    expect(persisted.state).not.toHaveProperty("poppedOut");

    vi.resetModules();
    const second = await import("./maestroStore");
    expect(second.useMaestroStore.getState().poppedOut).toBe(false);
  });
});
