import { describe, expect, it } from "@effect/vitest";

import { suiteAuthorityMessage, suiteAuthorityRefusal } from "./authority.ts";

describe("suiteAuthorityRefusal", () => {
  it("refuses every merge, auto-merge included", () => {
    expect(suiteAuthorityRefusal("pull_request_merge", { expectedHeadSha: "abc" })).toBe("merge");
    expect(
      suiteAuthorityRefusal("pull_request_merge", { expectedHeadSha: "abc", auto: true }),
    ).toBe("merge");
    expect(suiteAuthorityRefusal("pull_request_merge", { stack: true })).toBe("merge");
  });

  it("refuses opening a pull request, which pushes first", () => {
    expect(suiteAuthorityRefusal("pull_request_create", { title: "Add tools", body: "" })).toBe(
      "push",
    );
  });

  it("refuses only the approving verdict of a review", () => {
    expect(suiteAuthorityRefusal("pull_request_review", { verdict: "approve" })).toBe("approve");
    expect(suiteAuthorityRefusal("pull_request_review", { verdict: "comment" })).toBeNull();
    expect(suiteAuthorityRefusal("pull_request_review", { verdict: "request_changes" })).toBeNull();
    expect(suiteAuthorityRefusal("pull_request_review", {})).toBeNull();
  });

  it("leaves every other tool alone", () => {
    for (const tool of [
      "pull_request_read",
      "pull_request_list",
      "pull_request_update",
      "pull_request_respond",
      "ci_logs",
      "ci_rerun",
      "kcode_thread_launch",
      "kcode_thread_steer",
      "kcode_pending_request",
    ])
      expect(suiteAuthorityRefusal(tool, { verdict: "approve", decision: "approve" })).toBeNull();
  });

  it("reads nothing but the parameters it was given", () => {
    expect(suiteAuthorityRefusal("pull_request_merge", null)).toBe("merge");
    expect(suiteAuthorityRefusal("pull_request_review", null)).toBeNull();
    expect(suiteAuthorityRefusal("pull_request_review", "approve")).toBeNull();
  });
});

describe("suite authority words", () => {
  it("answers each refusal with a sentence that sends the user", () => {
    expect(suiteAuthorityMessage("approve")).toBe(
      "A Suite may not approve a request. Ask the user to do it.",
    );
    expect(suiteAuthorityMessage("merge")).toBe("A Suite may not merge. Ask the user to do it.");
    expect(suiteAuthorityMessage("push")).toBe("A Suite may not push. Ask the user to do it.");
  });
});
