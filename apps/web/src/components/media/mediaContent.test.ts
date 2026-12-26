import { expect, it, vi } from "vite-plus/test";

import { readMediaBlob, readMediaPng, mediaProxyUrl } from "./mediaContent";

const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

it("copies a data URL image without fetching it", async () => {
  // The desktop renderer's connect-src rejects data: URLs the way fetch rejects a CORS failure.
  using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
  const src = `data:image/png;base64,${btoa(String.fromCharCode(...PNG_BYTES))}`;

  const png = await readMediaPng(src);

  expect(fetch).not.toHaveBeenCalled();
  expect(png.type).toBe("image/png");
  expect([...new Uint8Array(await png.arrayBuffer())]).toEqual(PNG_BYTES);
});

it("reads media the renderer cannot fetch through the desktop main process", async () => {
  using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
  const readMedia = vi.fn().mockResolvedValue({
    status: 200,
    mimeType: "image/png",
    data: new Uint8Array(PNG_BYTES),
  });
  vi.stubGlobal("window", { desktopBridge: { readMedia } });
  try {
    const png = await readMediaPng("https://example.com/image.png");

    expect(fetch).toHaveBeenCalledOnce();
    expect(readMedia).toHaveBeenCalledWith("https://example.com/image.png");
    expect([...new Uint8Array(await png.arrayBuffer())]).toEqual(PNG_BYTES);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("decodes data URL escapes as raw bytes and keeps malformed ones literal", async () => {
  const blob = await readMediaBlob("data:text/plain,%89a%2%zzé%4%41");

  expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([
    0x89, 0x61, 0x25, 0x32, 0x25, 0x7a, 0x7a, 0xc3, 0xa9, 0x25, 0x34, 0x41,
  ]);
});

it("builds a same-origin server proxy URL for remote http(s) media only", () => {
  expect(
    mediaProxyUrl(
      "https://kcode.test",
      "https://cdn.example.com/image.png?a=1&b=2",
      "https://kcode.test",
    ),
  ).toBe(
    `https://kcode.test/api/media/proxy?url=${encodeURIComponent("https://cdn.example.com/image.png?a=1&b=2")}`,
  );
  expect(
    mediaProxyUrl("http://127.0.0.1:3773", "http://cdn.example.com/a.png", "http://127.0.0.1:3773"),
  ).toBe(
    `http://127.0.0.1:3773/api/media/proxy?url=${encodeURIComponent("http://cdn.example.com/a.png")}`,
  );
  expect(
    mediaProxyUrl("https://kcode.test", "data:image/png;base64,AAAA", "https://kcode.test"),
  ).toBeNull();
  expect(
    mediaProxyUrl("https://kcode.test", "blob:https://kcode.test/id", "https://kcode.test"),
  ).toBeNull();
  expect(
    mediaProxyUrl(
      "https://remote.example.com",
      "https://cdn.example.com/a.png",
      "https://kcode.test",
    ),
  ).toBeNull();
  expect(
    mediaProxyUrl("https://kcode.test", "https://cdn.example.com/a.png", undefined),
  ).toBeNull();
  expect(
    mediaProxyUrl("not a url", "https://cdn.example.com/a.png", "https://kcode.test"),
  ).toBeNull();
  expect(
    mediaProxyUrl("https://kcode.test/env/", "https://cdn.example.com/a.png", "https://kcode.test"),
  ).toBe(
    `https://kcode.test/env/api/media/proxy?url=${encodeURIComponent("https://cdn.example.com/a.png")}`,
  );
});
