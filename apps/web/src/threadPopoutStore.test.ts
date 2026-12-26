import { scopeThreadRef } from "@kcode/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@kcode/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  revealThreadPopout,
  trackWindowButtons,
  useThreadPopoutStore,
  type ThreadPopout,
} from "./threadPopoutStore";

const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread-1"));

function popout(window: Window): ThreadPopout {
  return {
    key: "local:thread-1",
    name: "kcode-thread-popout:1",
    threadRef,
    window,
  } as ThreadPopout;
}

function fakeDocument() {
  const attributes = new Set<string>();
  return {
    body: {
      toggleAttribute(name: string, force?: boolean) {
        const next = force ?? !attributes.has(name);
        if (next) attributes.add(name);
        else attributes.delete(name);
        return next;
      },
      hasAttribute: (name: string) => attributes.has(name),
    },
  } as unknown as Document;
}

afterEach(() => {
  useThreadPopoutStore.setState({ popouts: [], citations: {}, workingKey: null });
  vi.unstubAllGlobals();
});

describe("thread pop-outs", () => {
  it("focuses a pop-out from the browser when there is no desktop bridge", () => {
    const focus = vi.fn();
    vi.stubGlobal("window", { desktopBridge: undefined });
    useThreadPopoutStore.setState({ popouts: [popout({ focus } as unknown as Window)] });

    expect(revealThreadPopout(threadRef)).toBe(true);
    expect(focus).toHaveBeenCalledOnce();
  });

  it("raises a pop-out through the desktop bridge when it is present", () => {
    const focus = vi.fn();
    const reveal = vi.fn(async () => true);
    vi.stubGlobal("window", { desktopBridge: { revealThreadPopout: reveal } });
    useThreadPopoutStore.setState({ popouts: [popout({ focus } as unknown as Window)] });

    expect(revealThreadPopout(threadRef)).toBe(true);
    expect(reveal).toHaveBeenCalledWith("kcode-thread-popout:1");
    expect(focus).not.toHaveBeenCalled();
  });
});

describe("trackWindowButtons", () => {
  it("leaves window button attributes off in a browser", () => {
    vi.stubGlobal("navigator", { platform: "MacIntel" });
    vi.stubGlobal("window", { desktopBridge: undefined });
    const child = fakeDocument();

    const stop = trackWindowButtons(child, "kcode-thread-popout:1");

    expect(child.body.hasAttribute("data-popout-window-buttons")).toBe(false);
    expect(child.body.hasAttribute("data-window-fullscreen")).toBe(false);
    stop();
  });

  it("tracks the desktop window's fullscreen state on the pop-out", () => {
    vi.stubGlobal("navigator", { platform: "MacIntel" });
    const listeners: Array<(fullscreen: boolean) => void> = [];
    const unsubscribe = vi.fn();
    const onWindowFullscreenStateChange = vi.fn((listener: (fullscreen: boolean) => void) => {
      listeners.push(listener);
      return unsubscribe;
    });
    vi.stubGlobal("window", { desktopBridge: { onWindowFullscreenStateChange } });
    const child = fakeDocument();

    const stop = trackWindowButtons(child, "kcode-thread-popout:1");

    expect(onWindowFullscreenStateChange).toHaveBeenCalledWith(
      expect.any(Function),
      "kcode-thread-popout:1",
    );
    expect(child.body.hasAttribute("data-popout-window-buttons")).toBe(true);
    expect(listeners).toHaveLength(1);
    listeners[0]!(true);
    expect(child.body.hasAttribute("data-popout-window-buttons")).toBe(false);
    expect(child.body.hasAttribute("data-window-fullscreen")).toBe(true);
    listeners[0]!(false);
    expect(child.body.hasAttribute("data-popout-window-buttons")).toBe(true);
    expect(child.body.hasAttribute("data-window-fullscreen")).toBe(false);
    stop();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});
