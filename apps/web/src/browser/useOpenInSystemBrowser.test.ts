import { describe, expect, it } from "vite-plus/test";

import {
  isPreviewGatewayUrl,
  loopbackWebPort,
  prefersInAppPreviewForLoopbackLink,
} from "./useOpenInSystemBrowser";

describe("preview gateway URLs", () => {
  it("recognizes gateway paths including ones inside a linked peer proxy path", () => {
    expect(isPreviewGatewayUrl("https://relay.example.com/api/preview/forward/3000/docs")).toBe(
      true,
    );
    expect(isPreviewGatewayUrl("https://relay.example.com/api/preview/forward/3000/")).toBe(true);
    expect(
      isPreviewGatewayUrl(
        "https://app.example/api/links/proxy/environment-b/api/preview/forward/5173/app",
      ),
    ).toBe(true);
    expect(isPreviewGatewayUrl("https://relay.example.com/docs")).toBe(false);
    expect(isPreviewGatewayUrl("https://relay.example.com/api/preview/forwarder/3000")).toBe(false);
    expect(isPreviewGatewayUrl("not a url")).toBe(false);
  });
});

describe("loopback web links", () => {
  it("recognizes every web loopback host and extracts its port", () => {
    expect(loopbackWebPort("http://localhost:3000/app")).toBe(3000);
    expect(loopbackWebPort("http://app.localhost:5173/x?y=1")).toBe(5173);
    expect(loopbackWebPort("http://[::1]:8081/config")).toBe(8081);
    expect(loopbackWebPort("http://0.0.0.0:8081/config")).toBe(8081);
    expect(loopbackWebPort("http://127.0.0.1:3000")).toBe(3000);
    expect(loopbackWebPort("https://localhost/x")).toBe(443);
    expect(loopbackWebPort("http://example.com:3000")).toBeNull();
    expect(loopbackWebPort("ftp://localhost:21")).toBeNull();
    expect(loopbackWebPort("not a url")).toBeNull();
  });

  it("prefers the in-app preview only for unmodified clicks on remote loopback links", () => {
    const base = {
      isElectron: false,
      isLocalEnvironment: false,
      href: "http://localhost:5173/app",
      hasThread: true,
      canOperatePreview: true,
      previewAvailable: true,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
    };
    expect(prefersInAppPreviewForLoopbackLink(base)).toBe(true);
    expect(prefersInAppPreviewForLoopbackLink({ ...base, href: "http://app.localhost:5173" })).toBe(
      true,
    );
    expect(prefersInAppPreviewForLoopbackLink({ ...base, href: "https://example.com" })).toBe(
      false,
    );
    expect(prefersInAppPreviewForLoopbackLink({ ...base, isElectron: true })).toBe(false);
    expect(prefersInAppPreviewForLoopbackLink({ ...base, isLocalEnvironment: true })).toBe(false);
    expect(prefersInAppPreviewForLoopbackLink({ ...base, hasThread: false })).toBe(false);
    expect(prefersInAppPreviewForLoopbackLink({ ...base, canOperatePreview: false })).toBe(false);
    expect(prefersInAppPreviewForLoopbackLink({ ...base, previewAvailable: false })).toBe(false);
    expect(prefersInAppPreviewForLoopbackLink({ ...base, href: undefined })).toBe(false);
    expect(prefersInAppPreviewForLoopbackLink({ ...base, button: 1 })).toBe(false);
    expect(prefersInAppPreviewForLoopbackLink({ ...base, button: 2 })).toBe(false);
    expect(prefersInAppPreviewForLoopbackLink({ ...base, metaKey: true })).toBe(false);
    expect(prefersInAppPreviewForLoopbackLink({ ...base, ctrlKey: true })).toBe(false);
    expect(prefersInAppPreviewForLoopbackLink({ ...base, shiftKey: true })).toBe(false);
    expect(prefersInAppPreviewForLoopbackLink({ ...base, altKey: true })).toBe(false);
  });
});
