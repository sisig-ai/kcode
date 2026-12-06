import { afterEach, describe, expect, it, vi } from "vite-plus/test";

interface FakeWindow {
  closed: boolean;
  focus: ReturnType<typeof vi.fn>;
}

function fakeWindow(): FakeWindow {
  return { closed: false, focus: vi.fn() };
}

function stubWindowOpen(open: ReturnType<typeof vi.fn>): void {
  vi.stubGlobal("window", { open });
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
});

describe("maestro window", () => {
  it("opens the hash route in Electron and the path route on the web", async () => {
    const { resolveMaestroWindowUrl } = await import("./maestroWindow");

    expect(resolveMaestroWindowUrl(true)).toBe("/#/maestro");
    expect(resolveMaestroWindowUrl(false)).toBe("/maestro");
  });

  it("reports a blocked popup and stores nothing", async () => {
    const open = vi.fn(() => null);
    stubWindowOpen(open);
    const { MAESTRO_WINDOW_NAME, MAESTRO_WINDOW_PATH, openMaestroWindow } =
      await import("./maestroWindow");

    expect(openMaestroWindow()).toBe(false);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(
      MAESTRO_WINDOW_PATH,
      MAESTRO_WINDOW_NAME,
      "popup,width=480,height=760",
    );
  });

  it("focuses an open window instead of opening a second one", async () => {
    const first = fakeWindow();
    const open = vi.fn(() => first);
    stubWindowOpen(open);
    const { openMaestroWindow } = await import("./maestroWindow");

    expect(openMaestroWindow()).toBe(true);
    expect(openMaestroWindow()).toBe(true);

    expect(open).toHaveBeenCalledTimes(1);
    expect(first.focus).toHaveBeenCalledTimes(2);
  });

  it("opens again once the old window is closed", async () => {
    const first = fakeWindow();
    const second = fakeWindow();
    const open = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    stubWindowOpen(open);
    const { openMaestroWindow } = await import("./maestroWindow");

    expect(openMaestroWindow()).toBe(true);
    first.closed = true;
    expect(openMaestroWindow()).toBe(true);

    expect(open).toHaveBeenCalledTimes(2);
    expect(second.focus).toHaveBeenCalledTimes(1);
  });
});
