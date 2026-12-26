import { describe, expect, it } from "vite-plus/test";

import {
  isServerPreviewPdf,
  legacyDesktopTabMoveTarget,
  previewScreenshotFile,
} from "./previewViewLogic";

describe("preview view fallbacks", () => {
  it("offers moving a desktop-runtime tab to a server browser only in the web app", () => {
    const desktopSnapshot = { runtime: "desktop" as const };
    expect(
      legacyDesktopTabMoveTarget({
        hasPreviewBridge: false,
        serverBrowser: true,
        snapshot: desktopSnapshot,
      }),
    ).toBe("server");
    expect(
      legacyDesktopTabMoveTarget({
        hasPreviewBridge: true,
        serverBrowser: true,
        snapshot: desktopSnapshot,
      }),
    ).toBeNull();
    expect(
      legacyDesktopTabMoveTarget({
        hasPreviewBridge: false,
        serverBrowser: false,
        snapshot: desktopSnapshot,
      }),
    ).toBeNull();
    expect(
      legacyDesktopTabMoveTarget({
        hasPreviewBridge: false,
        serverBrowser: true,
        snapshot: { runtime: "server" },
      }),
    ).toBeNull();
    expect(
      legacyDesktopTabMoveTarget({ hasPreviewBridge: false, serverBrowser: true, snapshot: null }),
    ).toBeNull();
  });

  it("recognizes an embedded PDF served from the environment's assets", () => {
    expect(
      isServerPreviewPdf(
        {
          _tag: "Success",
          url: "https://relay.example.com/api/assets/report.pdf",
          title: "Report",
        },
        "https://relay.example.com",
      ),
    ).toBe(true);
    expect(
      isServerPreviewPdf(
        { _tag: "Success", url: "https://relay.example.com/docs", title: "Docs" },
        "https://relay.example.com",
      ),
    ).toBe(false);
    expect(isServerPreviewPdf({ _tag: "Idle" }, "https://relay.example.com")).toBe(false);
  });

  it("builds a PNG file from the server screenshot payload", async () => {
    const file = previewScreenshotFile("tab-1", {
      data: "aGVsbG8=",
      mimeType: "image/png",
    });
    expect(file.name).toBe("preview-tab-1.png");
    expect(file.type).toBe("image/png");
    expect(new TextDecoder().decode(await file.arrayBuffer())).toBe("hello");
  });
});
