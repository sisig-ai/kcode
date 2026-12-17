import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2LinkedSender,
} from "@kcode/contracts";

import { isDirectUserPrompt, suiteAuthorityMessage, suiteAuthorityRefusal } from "./authority.ts";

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

describe("isDirectUserPrompt", () => {
  const typed = {
    id: MessageId.make("message:one"),
    createdBy: "user" as const,
  };
  const linkedSender: OrchestrationV2LinkedSender = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread:sender"),
    title: "Invoice dates",
  };

  it("is direct when the user typed the prompt", () => {
    expect(isDirectUserPrompt(typed)).toBe(true);
  });

  it("is not direct for a Suite sweep wake, whatever its sender says", () => {
    expect(isDirectUserPrompt({ ...typed, id: MessageId.make("message:suite-wake:turn-1") })).toBe(
      false,
    );
    expect(isDirectUserPrompt({ ...typed, createdBy: "agent" })).toBe(false);
  });

  it("is not direct for a Kanban nudge sent from a card", () => {
    expect(
      isDirectUserPrompt({ ...typed, id: MessageId.make("message:suite-nudge:card-001") }),
    ).toBe(false);
    expect(
      isDirectUserPrompt({
        ...typed,
        id: MessageId.make("message:suite-nudge:card-001"),
        outsideSender: { label: "Grok Bot", authority: "delegated" },
      }),
    ).toBe(false);
  });

  it("is not direct for a scheduled task", () => {
    expect(
      isDirectUserPrompt({ ...typed, scheduledTaskId: ScheduledTaskId.make("task:follow-up") }),
    ).toBe(false);
  });

  it("is not direct when another thread or agent sent it", () => {
    expect(isDirectUserPrompt({ ...typed, senderThreadId: ThreadId.make("thread:sender") })).toBe(
      false,
    );
    expect(isDirectUserPrompt({ ...typed, linkedSender })).toBe(false);
  });

  it("is direct only for an outside client with delegated authority", () => {
    expect(
      isDirectUserPrompt({
        ...typed,
        createdBy: "agent",
        outsideSender: { label: "Grok Bot", authority: "delegated" },
      }),
    ).toBe(true);
    expect(
      isDirectUserPrompt({
        ...typed,
        createdBy: "agent",
        outsideSender: { label: "Grok Bot", authority: "unattended" },
      }),
    ).toBe(false);
    expect(
      isDirectUserPrompt({
        ...typed,
        createdBy: "agent",
        scheduledTaskId: ScheduledTaskId.make("task:follow-up"),
        outsideSender: { label: "Grok Bot", authority: "delegated" },
      }),
    ).toBe(false);
  });
});

describe("suite authority words", () => {
  it("answers each refusal with a sentence that sends the user", () => {
    expect(suiteAuthorityMessage("approve")).toBe(
      "A Suite may not approve a request during a background check. Ask the user to do it.",
    );
    expect(suiteAuthorityMessage("merge")).toBe(
      "A Suite may not merge during a background check. Ask the user to do it.",
    );
    expect(suiteAuthorityMessage("push")).toBe(
      "A Suite may not push during a background check. Ask the user to do it.",
    );
  });
});
