import { describe, expect, it } from "@effect/vitest";

import { isInQuietHours } from "./suiteQuietHours.ts";

const NOW = Date.parse("2026-03-01T12:00:00.000Z");

describe("isInQuietHours", () => {
  it("handles a window that crosses midnight in Asia/Manila", () => {
    const quiet = { start: "22:00", end: "07:00", timeZone: "Asia/Manila" };
    // 2026-01-15T15:20:00Z is 23:20 in Manila.
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T15:20:00Z"))).toBe(true);
    // 2026-01-14T22:30:00Z is 06:30 in Manila.
    expect(isInQuietHours(quiet, Date.parse("2026-01-14T22:30:00Z"))).toBe(true);
    // 2026-01-14T23:00:00Z is exactly 07:00 in Manila, the end of the window.
    expect(isInQuietHours(quiet, Date.parse("2026-01-14T23:00:00Z"))).toBe(false);
    // 2026-01-15T04:00:00Z is 12:00 in Manila.
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T04:00:00Z"))).toBe(false);
    // 2026-01-15T14:00:00Z is exactly 22:00 in Manila, the start of the window.
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T14:00:00Z"))).toBe(true);
  });

  it("follows daylight saving time in America/New_York", () => {
    const quiet = { start: "22:00", end: "07:00", timeZone: "America/New_York" };
    // Winter: 2026-01-15T04:30:00Z is 23:30 EST.
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T04:30:00Z"))).toBe(true);
    // Winter: 2026-01-15T11:59:00Z is 06:59 EST.
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T11:59:00Z"))).toBe(true);
    // Winter: 2026-01-15T13:00:00Z is 08:00 EST.
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T13:00:00Z"))).toBe(false);
    // Summer: 2026-07-16T02:30:00Z is 22:30 EDT, and 2026-07-16T12:00:00Z is 08:00 EDT.
    expect(isInQuietHours(quiet, Date.parse("2026-07-16T02:30:00Z"))).toBe(true);
    expect(isInQuietHours(quiet, Date.parse("2026-07-16T12:00:00Z"))).toBe(false);
  });

  it("handles a window inside one day", () => {
    const quiet = { start: "09:00", end: "17:00", timeZone: "Asia/Manila" };
    // 02:00Z is 10:00 Manila; 01:00Z is 09:00 Manila; 09:00Z is 17:00 Manila.
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T02:00:00Z"))).toBe(true);
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T01:00:00Z"))).toBe(true);
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T09:00:00Z"))).toBe(false);
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T00:59:00Z"))).toBe(false);
  });

  it("treats a missing, equal, or invalid window as no quiet hours", () => {
    expect(isInQuietHours(null, NOW)).toBe(false);
    expect(isInQuietHours({ start: "07:00", end: "07:00", timeZone: "Asia/Manila" }, NOW)).toBe(
      false,
    );
    expect(isInQuietHours({ start: "22:00", end: "07:00", timeZone: "Not/AZone" }, NOW)).toBe(
      false,
    );
    expect(isInQuietHours({ start: "22:00", end: "07:00", timeZone: "" }, NOW)).toBe(false);
  });
});
