import { scopeThreadRef } from "@kcode/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@kcode/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  revealThreadPopout,
  threadPopoutsSupported,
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

afterEach(() => {
  useThreadPopoutStore.setState({ popouts: [], citations: {}, workingKey: null });
  vi.unstubAllGlobals();
});

describe("thread pop-outs", () => {
  it("focuses a pop-out from the browser when there is no desktop bridge", () => {
    const focus = vi.fn();
    vi.stubGlobal("window", { desktopBridge: undefined });
    useThreadPopoutStore.setState({ popouts: [popout({ focus } as unknown as Window)] });

    expect(threadPopoutsSupported).toBe(true);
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
