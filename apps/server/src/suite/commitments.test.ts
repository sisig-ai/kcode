import { assert, describe, it } from "@effect/vitest";

import { evidenceGap, outcomeOf } from "./commitments.ts";

describe("evidenceGap", () => {
  it("accepts evidence that answers the done rule", () => {
    assert.isUndefined(evidenceGap("Tests pass", "All 35 tests passed."));
    assert.isUndefined(evidenceGap("Tests pass", "Tests pass: 0 failed, no errors."));
    assert.isUndefined(evidenceGap("PR merged into main", "Merged in abc123."));
  });

  it("refuses evidence that reports a failure, misses the rule, or is empty", () => {
    assert.include(evidenceGap("Tests pass", "Tests still fail on CI.") ?? "", "reports a problem");
    assert.include(evidenceGap("Tests pass", "2 tests failed.") ?? "", "reports a problem");
    assert.include(
      evidenceGap("Tests pass", "The tests don't pass yet.") ?? "",
      "reports a problem",
    );
    assert.include(evidenceGap("Tests pass", "The tests do not pass.") ?? "", "reports a problem");
    assert.include(evidenceGap("The bug is fixed", "Not fixed yet.") ?? "", "reports a problem");
    assert.include(evidenceGap("Tests pass", "The docs are updated.") ?? "", "does not mention");
    assert.include(evidenceGap("Tests pass", "  ") ?? "", "needs evidence");
  });
});

describe("outcomeOf", () => {
  it("takes the first line and cuts it to fit", () => {
    assert.equal(outcomeOf("\n  Fix the bug.\nDetails.", 300), "Fix the bug.");
    assert.equal(outcomeOf("abcdef", 4), "abc…");
  });
});
