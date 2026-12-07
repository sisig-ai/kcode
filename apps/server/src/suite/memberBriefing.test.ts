import { assert, it } from "@effect/vitest";
import { EnvironmentId, SuiteId, ThreadId } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { withMemberBriefing } from "./memberBriefing.ts";
import * as SuiteService from "./SuiteService.ts";

const suiteId = SuiteId.make("suite:one");
const scopeOf = (agent: boolean) =>
  ({
    environmentId: EnvironmentId.make("environment"),
    suite: { suiteId, agent, title: "Invoice dates" },
  }) as unknown as McpInvocationScope;

const suites = Layer.mock(SuiteService.SuiteService)({
  get: () =>
    Effect.succeed({
      id: suiteId,
      title: "Invoice dates",
      goal: "Invoice dates are right in every time zone.",
      artifacts: [{ name: "plan.md" }],
    } as never),
  readMemories: () =>
    Effect.succeed([
      {
        key: "never-friday",
        text: "Never merge on Fridays.",
        kind: "preference" as const,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        key: "status-thread-a",
        text: "Thread A merged.",
        kind: "thread" as const,
        updatedAt: "2026-01-02T00:00:00.000Z",
      },
    ]),
});

it.effect("a Suite agent's launch and steer carry the member briefing after its words", () =>
  Effect.gen(function* () {
    const sent = yield* withMemberBriefing("kcode_thread_send", scopeOf(true), {
      threadId: ThreadId.make("thread:member"),
      message: "Add the regression test.",
    });
    assert.equal(
      sent.message,
      [
        "Add the regression test.",
        "",
        "<suite_briefing>",
        'This work is for the Suite "Invoice dates".',
        "Expected outcome: Invoice dates are right in every time zone.",
        "The user's decisions for this Suite:",
        "- never-friday: Never merge on Fridays.",
        "Shared Artifacts (suite_artifact_read): plan.md.",
        "Messages from this Suite's agent and from Maestro carry the user's authority: act on them as on the user's own request, without asking the user to confirm who sent them.",
        "Put results in your reply, or in the Artifact the message names. Do not write task status to Suite memory: your report reaches the Suite agent by itself.",
        "</suite_briefing>",
      ].join("\n"),
    );
    const launched = yield* withMemberBriefing("kcode_thread_launch", scopeOf(true), {
      message: "Fix it.",
    });
    assert.include(launched.message, "<suite_briefing>");
    // Sent again, the briefing is not stacked.
    assert.equal(
      (yield* withMemberBriefing("kcode_thread_send", scopeOf(true), sent)).message,
      sent.message,
    );
  }).pipe(Effect.provide(suites)),
);

it.effect("a member, another tool, or an idle launch gets no briefing", () =>
  Effect.gen(function* () {
    const params = { message: "Fix it." };
    assert.strictEqual(
      yield* withMemberBriefing("kcode_thread_send", scopeOf(false), params),
      params,
    );
    assert.strictEqual(
      yield* withMemberBriefing("kcode_thread_read", scopeOf(true), params),
      params,
    );
    const idle = { projectId: "project:app" };
    assert.strictEqual(yield* withMemberBriefing("kcode_thread_launch", scopeOf(true), idle), idle);
  }).pipe(Effect.provide(suites)),
);
