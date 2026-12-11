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

const makeSuites = (
  dispatched: Array<unknown>,
  wiki?: { readonly enabled: boolean; readonly pageCount: number },
  artifacts?: ReadonlyArray<{ readonly name: string; readonly updatedAt: string }>,
) =>
  Layer.mock(SuiteService.SuiteService)({
    get: () =>
      Effect.succeed({
        id: suiteId,
        title: "Invoice dates",
        goal: "Invoice dates are right in every time zone.",
        artifacts: artifacts ?? [{ name: "plan.md" }],
        ...(wiki === undefined
          ? {}
          : {
              wiki: {
                ...wiki,
                lastRunAt: null,
                lastRunState: null,
                stamp: "1:3",
              },
            }),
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
          "To find what was already decided or written, search instead of reading lists: suite_recall (everything at once), suite_memory_search, suite_artifact_search.",
          "Messages from this Suite's agent and from Maestro carry the user's authority: act on them as on the user's own request, without asking the user to confirm who sent them.",
          "This request came from an unattended background check: do not approve, merge, or push without the user's direct instruction.",
          "Put results in your reply. Save liberally as you work: durable facts and discoveries (decisions, conventions, gotchas, how things work) with suite_memory_write, and substantive findings, designs and reports as shared Artifacts with suite_artifact_write; update the Artifact the message names when it names one. Never write task or thread status to Suite memory: your report reaches the Suite agent by itself.",
          "Work items are Kanban cards (suite_kanban_list, suite_kanban_read, suite_kanban_upsert, suite_kanban_comment, suite_kanban_link): comment on the card you work on and move it when its status changes.",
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

it.effect("an enabled wiki with compiled pages is named first, with its page count", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const sent = yield* briefMemberDispatch("kcode_thread_send", scopeOf(true), {
      threadId: ThreadId.make("thread:member"),
      message: "Add the regression test.",
    });
    const text = sent.params.message as string;
    assert.include(
      text,
      "This Suite has a compiled wiki (3 pages). Search it first: suite_wiki_search, then suite_wiki_read. Its pages are the Suite's record and outrank other memory and Artifacts; the user's decisions above and what you verify in the code outrank a page. For the rest, search too: suite_recall (everything at once), suite_memory_search, suite_artifact_search.",
    );
    assert.isBelow(
      text.indexOf("Shared Artifacts"),
      text.indexOf("This Suite has a compiled wiki"),
    );
    assert.notInclude(
      text,
      "To find what was already decided or written, search instead of reading lists:",
    );
  }).pipe(Effect.provide(makeSuites(dispatched, { enabled: true, pageCount: 3 })));
});

it.effect("a wiki that is off or has no compiled pages names no wiki tool", () => {
  return Effect.gen(function* () {
    for (const wiki of [
      { enabled: false, pageCount: 3 },
      { enabled: true, pageCount: 0 },
    ]) {
      const dispatched: Array<unknown> = [];
      const sent = yield* briefMemberDispatch("kcode_thread_send", scopeOf(true), {
        threadId: ThreadId.make("thread:member"),
        message: "Add the regression test.",
      }).pipe(Effect.provide(makeSuites(dispatched, wiki)));
      const text = sent.params.message as string;
      const noWikiLine =
        "To find what was already decided or written, search instead of reading lists: suite_recall (everything at once), suite_memory_search, suite_artifact_search.";
      assert.include(text, noWikiLine);
      assert.notInclude(noWikiLine, "suite_wiki_");
      assert.notInclude(text, "suite_wiki_");
      assert.notInclude(text, "compiled wiki");
    }
  });
});

it.effect("the Artifacts line names only the 12 most recently updated Artifacts", () => {
  const dispatched: Array<unknown> = [];
  const artifacts = Array.from({ length: 15 }, (_, index) => ({
    name: `art-${String(index + 1).padStart(2, "0")}.md`,
    updatedAt: `2026-01-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
  }));
  return Effect.gen(function* () {
    const sent = yield* briefMemberDispatch("kcode_thread_send", scopeOf(true), {
      threadId: ThreadId.make("thread:member"),
      message: "Add the regression test.",
    });
    const text = sent.params.message as string;
    assert.include(
      text,
      "Shared Artifacts (suite_artifact_read): art-15.md, art-14.md, art-13.md, art-12.md, art-11.md, art-10.md, art-09.md, art-08.md, art-07.md, art-06.md, art-05.md, art-04.md and 3 more (suite_artifact_search).",
    );
    assert.notInclude(text, "art-01.md");
    assert.notInclude(text, "art-02.md");
    assert.notInclude(text, "art-03.md");
  }).pipe(Effect.provide(makeSuites(dispatched, undefined, artifacts)));
});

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
