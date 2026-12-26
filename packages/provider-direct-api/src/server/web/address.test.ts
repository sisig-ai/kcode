import { describe, expect, it } from "@effect/vitest";

import { checkWebUrl, isAllowedWebAddress } from "./address.ts";

describe("web address policy", () => {
  it("refuses local and special IP literal URLs after URL normalisation", () => {
    const blocked = [
      "http://127.0.0.1/",
      "http://0.0.0.0/",
      "http://169.254.169.254/latest/meta-data",
      "http://10.1.2.3/",
      "http://100.64.1.1/",
      "http://172.16.0.1/",
      "http://192.168.1.1/",
      "http://198.18.0.1/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[fd00::1]/",
      "http://[fe80::1]/",
      "http://[64:ff9b::7f00:1]/",
      "http://2130706433/",
      "http://0x7f000001/",
      "http://0177.0.0.1/",
      "http://0x7f.0.0.1/",
      "http://127.1/",
    ];
    for (const url of blocked) {
      const result = checkWebUrl(url);
      expect(result.ok, url).toBe(false);
      if (!result.ok) expect(result.kind, url).toBe("blocked-address");
    }
  });

  it("allows public hosts and rejects other schemes and credentials", () => {
    expect(checkWebUrl("https://example.com/docs").ok).toBe(true);
    expect(checkWebUrl("http://8.8.8.8/").ok).toBe(true);
    expect(checkWebUrl("ftp://example.com/").ok).toBe(false);
    expect(checkWebUrl("file:///etc/passwd").ok).toBe(false);
    expect(checkWebUrl("javascript:alert(1)").ok).toBe(false);
    expect(checkWebUrl("https://user:pass@example.com/").ok).toBe(false);
    expect(checkWebUrl("not a url").ok).toBe(false);
  });

  it("allows only loopback when the test-only option is on", () => {
    expect(checkWebUrl("http://127.0.0.1:8080/", { allowLoopback: true }).ok).toBe(true);
    expect(checkWebUrl("http://localhost:8080/", { allowLoopback: true }).ok).toBe(true);
    expect(checkWebUrl("http://10.0.0.1/", { allowLoopback: true }).ok).toBe(false);
    expect(checkWebUrl("http://127.0.0.1:8080/").ok).toBe(false);
  });

  it("classifies DNS answers and literals with the shared address rules", () => {
    const denied = [
      "127.0.0.1",
      "0.0.0.0",
      "169.254.169.254",
      "10.1.2.3",
      "100.64.1.1",
      "172.16.0.1",
      "192.168.1.1",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "fd00::1",
      "fe80::1",
      "64:ff9b::7f00:1",
    ];
    for (const address of denied) {
      expect(isAllowedWebAddress(address, { source: "literal" }), address).toBe(false);
      expect(isAllowedWebAddress(address, { source: "dns" }), address).toBe(false);
    }
    expect(isAllowedWebAddress("198.18.0.1", { source: "literal" })).toBe(false);
    expect(isAllowedWebAddress("198.18.0.1", { source: "dns" })).toBe(true);
    expect(isAllowedWebAddress("198.19.255.254", { source: "dns" })).toBe(true);
    expect(isAllowedWebAddress("8.8.8.8", { source: "literal" })).toBe(true);
    expect(isAllowedWebAddress("2606:4700:4700::1111", { source: "dns" })).toBe(true);
  });
});
