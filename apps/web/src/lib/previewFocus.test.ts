import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { isBrowserSurfaceFocused, isPanelFindAvailable } from "./previewFocus";

interface Lookups {
  readonly closest?: (selector: string) => unknown;
  readonly query?: (selector: string) => ReadonlyArray<unknown>;
}

class FakeElement {
  readonly isConnected = true;

  constructor(
    readonly tagName: string,
    private readonly lookups: Lookups = {},
  ) {}

  closest(selector: string): unknown {
    return this.lookups.closest?.(selector) ?? null;
  }

  querySelector(selector: string): unknown {
    return this.lookups.query?.(selector)?.[0] ?? null;
  }

  querySelectorAll(selector: string): ReadonlyArray<unknown> {
    return this.lookups.query?.(selector) ?? [];
  }

  getClientRects(): ReadonlyArray<unknown> {
    return [{}];
  }
}

function fakeDocument(activeElement: unknown): Document {
  return { activeElement } as unknown as Document;
}

function panelFocused(panel: FakeElement): Document {
  return fakeDocument(
    new FakeElement("DIV", {
      closest: (selector) => (selector === "[data-preview-panel-mode]" ? panel : null),
    }),
  );
}

describe("preview focus", () => {
  beforeEach(() => {
    vi.stubGlobal("HTMLElement", FakeElement);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks the given window's document rather than this page's", () => {
    const doc = fakeDocument(new FakeElement("WEBVIEW"));
    expect(isBrowserSurfaceFocused(doc)).toBe(true);
    expect(isPanelFindAvailable(doc)).toBe(true);
  });

  it("finds a find responder inside the focused panel", () => {
    const panel = new FakeElement("DIV", {
      query: (selector) =>
        selector === "[data-panel-find-responder]" ? [new FakeElement("DIV")] : [],
    });
    const doc = panelFocused(panel);
    expect(isBrowserSurfaceFocused(doc)).toBe(false);
    expect(isPanelFindAvailable(doc)).toBe(true);
  });

  it("reports find unavailable when the focused panel has no responder", () => {
    expect(isPanelFindAvailable(panelFocused(new FakeElement("DIV")))).toBe(false);
  });
});
