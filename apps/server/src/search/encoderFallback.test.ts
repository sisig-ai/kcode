import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

const mode = vi.hoisted(() => ({ value: "missing" as "missing" | "corrupt" }));

vi.mock("./modelBytes.ts", () => ({
  loadModelBytes: async () => {
    if (mode.value === "missing") throw new Error("model file missing");
    // Same length as the pinned model, so only the digest check can reject it.
    return new Uint8Array(2_169_608);
  },
}));

it("returns null when the model bytes are missing", async () => {
  mode.value = "missing";
  vi.resetModules();
  const { loadEncoder } = await import("./encoder.ts");
  expect(await loadEncoder()).toBeNull();
});

it("returns null when the model bytes fail the digest check", async () => {
  mode.value = "corrupt";
  vi.resetModules();
  const { loadEncoder } = await import("./encoder.ts");
  expect(await loadEncoder()).toBeNull();
});
