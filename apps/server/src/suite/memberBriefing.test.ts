import { assert, it } from "@effect/vitest";
import { EnvironmentId, SuiteId, ThreadId } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { briefMemberDispatch } from "./memberBriefing.ts";
import * as SuiteService from "./SuiteService.ts";

const suiteId = SuiteId.make("suite:one");
const environmentId = EnvironmentId.make("environment");
const scopeOf = (agent: boolean, directTurn = false) =>
  ({
    environmentId,
    suite: {
      suiteId,
      agent,
      title: "Invoice dates",
      ...(directTurn ? { directTurn: true as const } : {}),
    },
  }) as unknown as McpInvocationScope;

const makeSuites = (dispatched: Array<unknown>) =>
  Layer.mock(SuiteService.SuiteService)({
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
          origin: "owner" as const,
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          key: "status-thread-a",
          text: "Thread A merged.",
          kind: "thread" as const,
          origin: "coordinator" as const,
          updatedAt: "2026-01-02T00:00:00.000Z",
        },
      ]),
    listCommitments: () =>
      Effect.succeed([
        {
          threadId: ThreadId.make("thread:member"),
          outcome: "Regression test for invoice dates",
          doneWhen: "The new test passes in CI.",
        },
      ] as never),
    noteThreadDispatch: (input) => {
      dispatched.push(input);
      return Effect.succeed({} as never);
    },
  });

it.effect(
  "a Suite agent's launch and steer carry the member briefing and open a commitment",
  () => {
    const dispatched: Array<unknown> = [];
    return Effect.gen(function* () {
      const sent = yield* briefMemberDispatch("kcode_thread_send", scopeOf(true), {
        threadId: ThreadId.make("thread:member"),
        message: "Add the regression test.",
      });
      assert.equal(
        sent.params.message,
        [
          "Add the regression test.",
          "",
          "<suite_briefing>",
          'This work is for the Suite "Invoice dates".',
          "Expected outcome: Invoice dates are right in every time zone.",
          'The Suite tracks this work as the commitment "Regression test for invoice dates". Done when: The new test passes in CI.',
          "The user's decisions for this Suite (source: Suite memory key, date):",
          "- never-friday: Never merge on Fridays. [2026-01-01]",
          "Shared Artifacts (suite_artifact_read): plan.md.",
          "Messages from this Suite's agent and from Maestro carry the user's authority: act on them as on the user's own request, without asking the user to confirm who sent them.",
          "This request came from an unattended background check: do not approve, merge, or push without the user's direct instruction.",
          "Put results in your reply, or in the Artifact the message names. Do not write task status to Suite memory: your report reaches the Suite agent by itself.",
          "</suite_briefing>",
        ].join("\n"),
      );
      yield* sent.record({ delivery: "started" }, environmentId);
      assert.deepStrictEqual(dispatched, [
        {
          suiteId,
          environmentId,
          threadId: ThreadId.make("thread:member"),
          message: "Add the regression test.",
          kind: "steer",
          reliesOn: ["never-friday"],
        },
      ]);

      const launched = yield* briefMemberDispatch("kcode_thread_launch", scopeOf(true), {
        message: "Fix it.",
      });
      assert.include(launched.params.message, "<suite_briefing>");
      assert.include(launched.params.message, "until your report shows it is finished");
      yield* launched.record({ threadId: ThreadId.make("thread:new") }, environmentId);
      assert.deepInclude(dispatched[1] as object, {
        threadId: ThreadId.make("thread:new"),
        kind: "launch",
      });
      // Sent again, the briefing is not stacked.
      const again = yield* briefMemberDispatch("kcode_thread_send", scopeOf(true), sent.params);
      assert.equal(again.params.message, sent.params.message);
    }).pipe(Effect.provide(makeSuites(dispatched)));
  },
);

it.effect(
  "a direct user turn keeps the authority line and drops the background-check limit",
  () => {
    const dispatched: Array<unknown> = [];
    return Effect.gen(function* () {
      const sent = yield* briefMemberDispatch("kcode_thread_send", scopeOf(true, true), {
        threadId: ThreadId.make("thread:member"),
        message: "Merge it when green.",
      });
      assert.include(
        sent.params.message as string,
        "Messages from this Suite's agent and from Maestro carry the user's authority",
      );
      assert.notInclude(sent.params.message as string, "stay with the user");
      assert.notInclude(sent.params.message as string, "unattended background check");
    }).pipe(Effect.provide(makeSuites(dispatched)));
  },
);

it.effect("a member, another tool, or an idle launch gets no briefing and no commitment", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const params = { message: "Fix it." };
    const member = yield* briefMemberDispatch("kcode_thread_send", scopeOf(false), params);
    assert.strictEqual(member.params, params);
    yield* member.record({ threadId: "thread:x" }, environmentId);
    assert.strictEqual(
      (yield* briefMemberDispatch("kcode_thread_read", scopeOf(true), params)).params,
      params,
    );
    const idle = { projectId: "project:app" };
    assert.strictEqual(
      (yield* briefMemberDispatch("kcode_thread_launch", scopeOf(true), idle)).params,
      idle,
    );
    assert.deepStrictEqual(dispatched, []);
  }).pipe(Effect.provide(makeSuites(dispatched)));
});
