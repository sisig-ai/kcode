import { assert, it } from "@effect/vitest";

import { isRolloverDue, localDateOf } from "./rolloverDay.ts";

it("a 04:00 boundary moves a pre-04:00 instant to the previous day", () => {
  assert.equal(localDateOf(Date.parse("2026-01-10T01:30:00Z"), "04:00", "UTC"), "2026-01-09");
  assert.equal(localDateOf(Date.parse("2026-01-10T04:00:00Z"), "04:00", "UTC"), "2026-01-10");
  assert.equal(localDateOf(Date.parse("2026-01-10T04:01:00Z"), "04:00", "UTC"), "2026-01-10");
});

it("the boundary follows the given zone", () => {
  const instant = Date.parse("2026-01-09T20:00:00Z");
  assert.equal(localDateOf(instant, "04:00", "Asia/Manila"), "2026-01-10");
  assert.equal(localDateOf(instant, "04:00", "UTC"), "2026-01-09");
});

it("the boundary stays on the local calendar across a DST day", () => {
  // 2026-03-08 02:00 America/New_York jumps to 03:00.
  assert.equal(
    localDateOf(Date.parse("2026-03-08T07:30:00Z"), "04:00", "America/New_York"),
    "2026-03-07",
  );
  assert.equal(
    localDateOf(Date.parse("2026-03-08T08:00:00Z"), "04:00", "America/New_York"),
    "2026-03-08",
  );
});

it("a null zone uses the process zone", () => {
  const instant = Date.parse("2026-01-09T20:00:00Z");
  const processZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.equal(localDateOf(instant, "04:00", null), localDateOf(instant, "04:00", processZone));
});

it("a chat is due when its last finished date is older or absent", () => {
  assert.isTrue(isRolloverDue("2026-01-10", undefined));
  assert.isTrue(isRolloverDue("2026-01-10", "2026-01-09"));
  assert.isFalse(isRolloverDue("2026-01-10", "2026-01-10"));
  assert.isFalse(isRolloverDue("2026-01-10", "2026-01-11"));
});
