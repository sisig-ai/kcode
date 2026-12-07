import { MessageId, RunId, type OrchestrationV2Run } from "@kcode/contracts";
import { expect, it } from "vite-plus/test";

import { activeBackgroundCheckRun } from "./suiteBackgroundCheck";

const WAKE = MessageId.make("message:suite-wake:turn-1");

const run = (
  id: string,
  userMessageId: MessageId,
  status: OrchestrationV2Run["status"],
): Pick<OrchestrationV2Run, "id" | "userMessageId" | "status"> => ({
  id: RunId.make(id),
  userMessageId,
  status,
});

it("finds the running background check among finished and user runs", () => {
  const found = activeBackgroundCheckRun([
    run("run:user", MessageId.make("message:user-1"), "completed"),
    run("run:done", WAKE, "completed"),
    run("run:check", WAKE, "running"),
  ]);

  expect(found?.id).toBe("run:check");
});

it("ignores a queued background check, which has no provider turn to interrupt", () => {
  expect(activeBackgroundCheckRun([run("run:queued", WAKE, "queued")])).toBeNull();
});

it("ignores a running run a person started in the same chat", () => {
  expect(
    activeBackgroundCheckRun([run("run:user", MessageId.make("message:user-1"), "running")]),
  ).toBeNull();
});

it("finds nothing once the background check has finished", () => {
  expect(
    activeBackgroundCheckRun([
      run("run:interrupted", WAKE, "interrupted"),
      run("run:failed", WAKE, "failed"),
    ]),
  ).toBeNull();
});
