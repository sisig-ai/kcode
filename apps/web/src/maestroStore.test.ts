import type { EnvironmentId, ThreadId } from "@kcode/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { MAESTRO_DOCK_STORAGE_KEY } from "./components/maestro/maestro.logic";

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

  it("keeps the ensureMaestro cache in memory only", async () => {
    const localStorage = stubBrowserStorage();
    const { useMaestroStore } = await import("./maestroStore");
    const ref = { environmentId: env, threadId: "thread-maestro" as ThreadId };

    useMaestroStore.getState().setThreadRef(ref);
    expect(useMaestroStore.getState().threadRefByEnvironment[env]).toEqual(ref);
    expect(localStorage.getItem(MAESTRO_DOCK_STORAGE_KEY) ?? "").not.toContain("thread-maestro");

    useMaestroStore.getState().clearThreadRef(env);
    expect(useMaestroStore.getState().threadRefByEnvironment[env]).toBeUndefined();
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
