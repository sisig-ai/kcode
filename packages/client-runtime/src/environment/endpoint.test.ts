import { describe, expect, it } from "vite-plus/test";

import {
  deriveWsBaseUrl,
  environmentEndpointUrl,
  normalizeHttpBaseUrl,
  resolveEnvironmentUrl,
} from "./endpoint.ts";

describe("advertised endpoint helpers", () => {
  it("normalizes HTTP and WebSocket base URLs", () => {
    expect(normalizeHttpBaseUrl("https://example.com/path?x=1#hash")).toBe("https://example.com/");
    expect(normalizeHttpBaseUrl("wss://example.com/socket")).toBe("https://example.com/");
    expect(deriveWsBaseUrl("https://example.com/api")).toBe("wss://example.com/");
    expect(deriveWsBaseUrl("http://127.0.0.1:3773")).toBe("ws://127.0.0.1:3773/");
  });

  it.each([
    ["http://a.test:3773", "/oauth/token", "http://a.test:3773/oauth/token"],
    ["http://a.test:3773/", "/oauth/token", "http://a.test:3773/oauth/token"],
    [
      "http://a.test:3773/api/links/proxy/b",
      "/oauth/token",
      "http://a.test:3773/api/links/proxy/b/oauth/token",
    ],
    [
      "http://a.test:3773/api/links/proxy/b/",
      "/api/auth/session",
      "http://a.test:3773/api/links/proxy/b/api/auth/session",
    ],
    ["https://a.test/base/", "relative/path", "https://a.test/base/relative/path"],
    ["https://a.test/base", "/api/assets/x", "https://a.test/base/api/assets/x"],
    ["https://a.test/base/", "https://other.test/x", "https://other.test/x"],
  ])("resolves %s + %s under the base path", (base, relative, expected) => {
    expect(resolveEnvironmentUrl(base, relative)).toBe(expected);
  });

  it.each([
    ["http://a.test:3773", "/oauth/token", "http://a.test:3773/oauth/token"],
    ["http://a.test:3773/", "/oauth/token", "http://a.test:3773/oauth/token"],
    [
      "http://a.test:3773/api/links/proxy/b/",
      "/api/auth/session",
      "http://a.test:3773/api/links/proxy/b/api/auth/session",
    ],
    [
      "http://a.test:3773/api/links/proxy/b/",
      "/api/auth/session?x=1#y",
      "http://a.test:3773/api/links/proxy/b/api/auth/session",
    ],
  ])("builds an endpoint URL from %s + %s", (base, pathname, expected) => {
    expect(environmentEndpointUrl(base, pathname)).toBe(expected);
  });
});
