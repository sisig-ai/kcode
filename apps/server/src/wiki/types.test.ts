import { assert, it } from "@effect/vitest";

import {
  PAGE_BODY_MAX_CHARS,
  SLUG_MAX_CHARS,
  SLUG_PATTERN,
  STANDING_ORDERS_SLUG,
  UNIT_MAX_CHARS,
  WIKI_CATEGORIES,
} from "./types.ts";

it("keeps the slug pattern lowercase and hyphen separated", () => {
  assert.isTrue(SLUG_PATTERN.test("standing-orders"));
  assert.isTrue(SLUG_PATTERN.test("a1-b2"));
  assert.isFalse(SLUG_PATTERN.test("Upper"));
  assert.isFalse(SLUG_PATTERN.test("-leading"));
  assert.isFalse(SLUG_PATTERN.test("double--dash"));
  assert.equal(SLUG_MAX_CHARS, 64);
});

it("pins the shared constants and category order", () => {
  assert.equal(UNIT_MAX_CHARS, 6000);
  assert.equal(PAGE_BODY_MAX_CHARS, 16000);
  assert.equal(STANDING_ORDERS_SLUG, "standing-orders");
  assert.deepEqual(
    [...WIKI_CATEGORIES],
    ["overview", "decisions", "architecture", "entities", "runbooks", "history", "open"],
  );
});
