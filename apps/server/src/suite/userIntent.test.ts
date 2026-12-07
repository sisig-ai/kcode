import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { dueDateOf, followUpIntentOf } from "./userIntent.ts";

// A Monday, 10:00 in Manila.
const zone = "Asia/Manila";
const zoned = (iso: string) =>
  Option.getOrThrow(DateTime.makeZoned(iso, { timeZone: zone, adjustForTimeZone: true }));
const now = zoned("2026-12-07T10:00:00");
const due = (text: string) => {
  const found = dueDateOf(text, now);
  return found === undefined ? undefined : DateTime.formatIsoZoned(found);
};

describe("followUpIntentOf", () => {
  it("records a dated follow-up from the user's sentence", () => {
    assert.deepStrictEqual(
      followUpIntentOf("Thanks. Follow up on Friday about the release notes.", now),
      {
        outcome: "Follow up on Friday about the release notes.",
        dueAt: "2026-12-11T01:00:00.000Z",
      },
    );
  });

  it("keeps an explicit request without a date, and ignores ordinary messages", () => {
    assert.deepStrictEqual(followUpIntentOf("Remind me to rotate the keys.", now), {
      outcome: "Remind me to rotate the keys.",
    });
    assert.equal(followUpIntentOf("Ship it on Friday.", now), undefined);
  });
});

describe("dueDateOf", () => {
  it("reads the common date words in the server's time zone", () => {
    assert.equal(due("tomorrow"), "2026-12-08T09:00:00.000+08:00[Asia/Manila]");
    assert.equal(due("today"), "2026-12-07T17:00:00.000+08:00[Asia/Manila]");
    assert.equal(due("next week"), "2026-12-14T09:00:00.000+08:00[Asia/Manila]");
    assert.equal(due("on monday"), "2026-12-14T09:00:00.000+08:00[Asia/Manila]");
    assert.equal(due("in 3 days"), "2026-12-10T09:00:00.000+08:00[Asia/Manila]");
    assert.equal(due("in 2 hours"), "2026-12-07T12:00:00.000+08:00[Asia/Manila]");
    assert.equal(due("on 2027-01-04"), "2027-01-04T09:00:00.000+08:00[Asia/Manila]");
    assert.equal(due("on Dec 10"), "2026-12-10T09:00:00.000+08:00[Asia/Manila]");
    assert.equal(due("on 3 January"), "2027-01-03T09:00:00.000+08:00[Asia/Manila]");
    assert.equal(due("end of week"), "2026-12-11T17:00:00.000+08:00[Asia/Manila]");
    assert.equal(due("sometime"), undefined);
  });
});
