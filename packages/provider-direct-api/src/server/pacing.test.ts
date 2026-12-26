import { assert, describe, it } from "@effect/vitest";

import { NOTICE_PREFIX } from "./cut.ts";
import { entriesWithNotice, makeTurnPacing, type PacingCall } from "./pacing.ts";
import type { TranscriptEntry } from "./types.ts";

const lookup = (overrides: Partial<PacingCall> = {}): PacingCall => ({
  name: "read_file",
  kind: "read",
  arguments: '{"path":"a.ts"}',
  output: "contents",
  isError: false,
  status: "completed",
  ...overrides,
});

const observeLookups = (pacing: ReturnType<typeof makeTurnPacing>, count: number, start = 1) => {
  for (let index = 0; index < count; index += 1) {
    pacing.observe({
      step: start + index,
      calls: [lookup({ arguments: JSON.stringify({ path: `file-${start + index}.ts` }) })],
    });
  }
};

const EDIT_NUDGE_PREFIX = `${NOTICE_PREFIX}You have used`;

describe("makeTurnPacing", () => {
  it("nudges every 5 lookup steps from 15", () => {
    const pacing = makeTurnPacing({ maxSteps: 1_000 });
    const thresholds = new Set([15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90]);
    const checkIns = new Map([
      [51, 50],
      [71, 70],
    ]);
    for (let step = 1; step <= 90; step += 1) {
      pacing.observe({
        step,
        calls: [lookup({ arguments: JSON.stringify({ path: `file-${step}.ts` }) })],
      });
      const notice = pacing.notice(step + 1);
      const checkIn = checkIns.get(step);
      if (checkIn !== undefined) {
        assert.include(notice ?? "", `You have used ${checkIn} steps in this turn.`);
        continue;
      }
      if (!thresholds.has(step)) {
        assert.isUndefined(notice, `no nudge at step ${step}`);
        continue;
      }
      assert.isDefined(notice);
      assert.isTrue(notice.startsWith(NOTICE_PREFIX));
      if (step >= 20) {
        assert.include(
          notice,
          `You have now used ${step} steps in a row on looking things up, and no file has been changed with the file tools.`,
        );
        assert.include(notice, "Stop looking things up.");
        assert.include(
          notice,
          "Use your next reply to write the first version of what the user asked for, or to give the answer, with what you know now.",
        );
        assert.include(
          notice,
          "Mark what you could not confirm; you can correct details afterwards.",
        );
        continue;
      }
      assert.include(notice, `You have used ${step} steps in a row on looking things up.`);
      assert.include(
        notice,
        "If you know enough to start, stop researching now and produce what the user asked for: write the file, make the change, or give the answer.",
      );
      assert.include(
        notice,
        "Get any facts that are still missing with one reply that makes all the calls together, and state what you could not confirm.",
      );
    }

    const at20 = makeTurnPacing({ maxSteps: 1_000 });
    observeLookups(at20, 19);
    at20.observe({ step: 20, calls: [lookup({ arguments: '{"path":"file-20.ts"}' })] });
    assert.include(
      at20.notice(21) ?? "",
      "You have now used 20 steps in a row on looking things up",
    );
    for (let step = 21; step <= 24; step += 1) {
      at20.observe({
        step,
        calls: [lookup({ arguments: JSON.stringify({ path: `file-${step}.ts` }) })],
      });
      assert.isUndefined(at20.notice(step + 1), `no nudge at step ${step}`);
    }
  });

  it("asks for a check-in at 50 steps and every 20 after, regardless of progress", () => {
    const edit = (step: number) =>
      lookup({
        name: "edit_file",
        kind: "file_change",
        arguments: JSON.stringify({ path: `file-${step}.ts` }),
      });
    const inTurn = (count: number) =>
      `${NOTICE_PREFIX}You have used ${count} steps in this turn. If what the user asked for exists and works, remove your temporary files and give the final answer now; small polish and more checks can wait. If important work is still missing, go on with the most important part.`;

    const pacing = makeTurnPacing({ maxSteps: 1_000 });
    for (let step = 1; step <= 50; step += 1) {
      pacing.observe({ step, calls: [edit(step)] });
      if (step < 50) assert.isUndefined(pacing.notice(step + 1), `no check-in at step ${step}`);
    }
    assert.equal(pacing.notice(51), inTurn(50));
    for (let step = 51; step <= 69; step += 1) {
      pacing.observe({ step, calls: [edit(step)] });
      assert.isUndefined(pacing.notice(step + 1), `no check-in at step ${step}`);
    }
    pacing.observe({ step: 70, calls: [edit(70)] });
    assert.equal(pacing.notice(71), inTurn(70));

    const pacingWins = makeTurnPacing({ maxSteps: 1_000 });
    observeLookups(pacingWins, 50);
    assert.include(
      pacingWins.notice(51) ?? "",
      "You have now used 50 steps in a row on looking things up",
    );
    assert.notInclude(pacingWins.notice(51) ?? "", "steps in this turn");
    assert.equal(pacingWins.notice(52), inTurn(50));

    const stuckWins = makeTurnPacing({ maxSteps: 1_000 });
    observeLookups(stuckWins, 47);
    const repeated = lookup({ arguments: '{"path":"same.ts"}', output: "same" });
    for (let step = 48; step <= 50; step += 1) {
      stuckWins.observe({ step, calls: [repeated] });
    }
    assert.include(stuckWins.notice(51) ?? "", "has given the same result 3 times");
    assert.equal(stuckWins.notice(52), inTurn(50));

    const dropped = makeTurnPacing({ maxSteps: 56 });
    for (let step = 1; step <= 50; step += 1) dropped.observe({ step, calls: [edit(step)] });
    assert.include(dropped.notice(51) ?? "", "6 steps left in this turn");
    assert.isUndefined(dropped.notice(52));

    const cleared = makeTurnPacing({ maxSteps: 1_000 });
    for (let step = 1; step <= 50; step += 1) cleared.observe({ step, calls: [edit(step)] });
    cleared.reset();
    assert.isUndefined(cleared.notice(51));
    for (let step = 51; step <= 99; step += 1) {
      cleared.observe({ step, calls: [edit(step)] });
      assert.isUndefined(cleared.notice(step + 1), `no check-in after reset at step ${step}`);
    }
    cleared.observe({ step: 100, calls: [edit(100)] });
    assert.equal(cleared.notice(101), inTurn(50));
  });

  it("uses the edited wording after a successful file change and resets the streak", () => {
    const pacing = makeTurnPacing({ maxSteps: 1_000 });
    pacing.observe({
      step: 1,
      calls: [lookup({ name: "edit_file", kind: "file_change", arguments: '{"path":"a.ts"}' })],
    });
    observeLookups(pacing, 14, 2);
    assert.isUndefined(pacing.notice(16));
    pacing.observe({
      step: 16,
      calls: [lookup({ arguments: '{"path":"b.ts"}' })],
    });
    const notice = pacing.notice(17);
    assert.isDefined(notice);
    assert.isTrue(notice.startsWith(EDIT_NUDGE_PREFIX));
    assert.include(notice, "You have used 15 steps since your last file change.");
    assert.include(
      notice,
      "If the work is done, stop checking and give the final answer. If not, make the next change now.",
    );
  });

  it("counts steps not calls, keeps shell from resetting, and neutralises MCP-only steps except tool_search", () => {
    const batched = makeTurnPacing({ maxSteps: 1_000 });
    observeLookups(batched, 14);
    batched.observe({
      step: 15,
      calls: [
        lookup({ arguments: '{"path":"a.ts"}' }),
        lookup({ arguments: '{"path":"b.ts"}' }),
        lookup({ arguments: '{"path":"c.ts"}' }),
      ],
    });
    assert.include(batched.notice(16) ?? "", "You have used 15 steps in a row");

    const shell = makeTurnPacing({ maxSteps: 1_000 });
    observeLookups(shell, 14);
    shell.observe({
      step: 15,
      calls: [lookup({ name: "shell", kind: "command", arguments: '{"command":"ls"}' })],
    });
    assert.include(shell.notice(16) ?? "", "You have used 15 steps in a row");

    const failedEdit = makeTurnPacing({ maxSteps: 1_000 });
    observeLookups(failedEdit, 14);
    failedEdit.observe({
      step: 15,
      calls: [
        lookup({
          name: "edit_file",
          kind: "file_change",
          arguments: '{"path":"a.ts"}',
          isError: true,
          status: "failed",
        }),
      ],
    });
    assert.include(failedEdit.notice(16) ?? "", "steps in a row on looking things up");

    const neutral = makeTurnPacing({ maxSteps: 1_000 });
    observeLookups(neutral, 14);
    neutral.observe({
      step: 15,
      calls: [lookup({ name: "mcp__docs__read", kind: "mcp", arguments: '{"id":"a"}' })],
    });
    assert.isUndefined(neutral.notice(16));
    neutral.observe({
      step: 16,
      calls: [lookup({ arguments: '{"path":"again.ts"}' })],
    });
    assert.include(neutral.notice(17) ?? "", "You have used 15 steps in a row");

    const searched = makeTurnPacing({ maxSteps: 1_000 });
    observeLookups(searched, 14);
    searched.observe({
      step: 15,
      calls: [
        lookup({
          name: "mcp__kcode__tool_search",
          kind: "mcp",
          arguments: '{"query":"web"}',
        }),
      ],
    });
    assert.include(searched.notice(16) ?? "", "You have used 15 steps in a row");

    const planned = makeTurnPacing({ maxSteps: 1_000 });
    observeLookups(planned, 14);
    planned.observe({
      step: 15,
      calls: [lookup({ name: "propose_plan", kind: "plan", arguments: '{"plan":"do it"}' })],
    });
    assert.isUndefined(planned.notice(16));
    observeLookups(planned, 14, 16);
    assert.isUndefined(planned.notice(30));
    planned.observe({ step: 30, calls: [lookup({ arguments: '{"path":"last.ts"}' })] });
    assert.include(planned.notice(31) ?? "", "You have used 15 steps in a row");
  });

  it("shows a notice once for repeated results and not after a cut step", () => {
    const pacing = makeTurnPacing({ maxSteps: 1_000 });
    const repeated = lookup({ arguments: '{"path":"a.ts"}', output: "same" });
    for (let step = 1; step <= 3; step += 1) {
      pacing.observe({ step, calls: [repeated] });
    }
    const notice = pacing.notice(4);
    assert.include(notice ?? "", "has given the same result 3 times");
    assert.equal(pacing.notice(4), notice);
    for (const [index, path] of ["b.ts", "c.ts", "d.ts"].entries()) {
      const step = 4 + index;
      pacing.observe({
        step,
        calls: [lookup({ arguments: JSON.stringify({ path }), output: "other" })],
      });
      assert.isUndefined(pacing.notice(step + 1));
    }

    const cut = makeTurnPacing({ maxSteps: 1_000 });
    observeLookups(cut, 15);
    assert.isDefined(cut.notice(16));
    assert.isUndefined(cut.notice(17));
  });

  it("notices a parallel batch that crosses the repeat threshold", () => {
    const pacing = makeTurnPacing({ maxSteps: 1_000 });
    const same = lookup({ arguments: '{"path":"a.ts"}', output: "same" });
    pacing.observe({ step: 1, calls: [same] });
    pacing.observe({ step: 2, calls: [same] });
    assert.isUndefined(pacing.notice(3));
    pacing.observe({ step: 3, calls: [same, same] });
    assert.include(pacing.notice(4) ?? "", "has given the same result 4 times");
  });

  it("does not repeat the pacing notice after a neutral MCP-only step", () => {
    const pacing = makeTurnPacing({ maxSteps: 1_000 });
    observeLookups(pacing, 15);
    assert.include(pacing.notice(16) ?? "", "You have used 15 steps in a row");
    pacing.observe({
      step: 16,
      calls: [lookup({ name: "mcp__docs__read", kind: "mcp", arguments: '{"id":"a"}' })],
    });
    assert.isUndefined(pacing.notice(17));
    pacing.observe({
      step: 17,
      calls: [lookup({ arguments: '{"path":"next.ts"}' })],
    });
    assert.isUndefined(pacing.notice(18));
  });

  it("finds a stuck A/B/A/B loop in the last 24 calls", () => {
    const pacing = makeTurnPacing({ maxSteps: 1_000 });
    const a = lookup({ arguments: '{"path":"a.ts"}', output: "same" });
    const b = lookup({ arguments: '{"path":"b.ts"}', output: "same" });
    const sequence = [a, b, a, b, a, b, a, b, a, b, a, b, a, b, a, b, a, b, a];
    for (const [index, call] of sequence.entries()) {
      pacing.observe({ step: index + 1, calls: [call] });
      const notice = pacing.notice(index + 2);
      if (index + 1 === 4) assert.isUndefined(notice);
      if (index + 1 === 5 || index + 1 === 9) {
        assert.isDefined(notice);
        assert.include(notice, "has given the same result");
        assert.include(notice, "change the approach");
        assert.include(notice, "wait inside one command");
      }
      if (index + 1 === 7 || index + 1 === 8 || index + 1 === 11) {
        assert.isUndefined(notice);
      }
      if (index + 1 === 10) assert.isUndefined(pacing.closing(index + 2));
      if (index + 1 === 19) {
        assert.equal(pacing.closing(index + 2), "stuck");
        assert.include(notice, "No tools can run now");
        assert.include(notice, "same call kept giving the same result");
      }
    }
  });

  it("does not force a stuck closing when other calls make progress", () => {
    const pacing = makeTurnPacing({ maxSteps: 1_000 });
    const unchanged = lookup({
      name: "mcp__status__get",
      kind: "mcp",
      arguments: '{"id":"status"}',
      output: "unchanged",
    });
    for (let step = 1; step <= 10; step += 1) {
      pacing.observe({
        step,
        calls: [
          unchanged,
          lookup({
            arguments: JSON.stringify({ path: `file-${step}.ts` }),
            output: `result ${step}`,
          }),
        ],
      });
    }
    assert.isUndefined(pacing.closing(11));
  });

  it("drops calls older than 24 from the stuck window and clears it on reset", () => {
    const aged = makeTurnPacing({ maxSteps: 1_000 });
    const repeated = lookup({ arguments: '{"path":"same.ts"}', output: "same" });
    for (let step = 1; step <= 9; step += 1) aged.observe({ step, calls: [repeated] });
    assert.isUndefined(aged.closing(10));
    for (let step = 10; step <= 33; step += 1) {
      aged.observe({
        step,
        calls: [lookup({ arguments: JSON.stringify({ path: `other-${step}.ts` }) })],
      });
    }
    assert.isUndefined(aged.closing(34));

    const reset = makeTurnPacing({ maxSteps: 1_000 });
    observeLookups(reset, 14);
    reset.reset();
    observeLookups(reset, 14, 20);
    assert.isUndefined(reset.notice(34));
    reset.observe({ step: 40, calls: [lookup({ arguments: '{"path":"after.ts"}' })] });
    assert.include(reset.notice(41) ?? "", "You have used 15 steps in a row");

    const cleared = makeTurnPacing({ maxSteps: 1_000 });
    observeLookups(cleared, 15);
    assert.isDefined(cleared.notice(16));
    cleared.reset();
    assert.isUndefined(cleared.notice(16));
  });

  it("normalises argument key order and whitespace for signatures", () => {
    const pacing = makeTurnPacing({ maxSteps: 1_000 });
    const variants = ['{"b":2,"a":1}', '{ "a" : 1, "b" : 2 }', '{"a":1, "b":2}'];
    for (const [index, argumentsValue] of variants.entries()) {
      pacing.observe({
        step: index + 1,
        calls: [lookup({ arguments: argumentsValue, output: "same" })],
      });
    }
    const notice = pacing.notice(4);
    assert.isDefined(notice);
    assert.include(notice, "has given the same result 3 times");
  });

  const longError = "The upstream server returned status 503.";
  const errorCall = (argumentsValue: string, overrides: Partial<PacingCall> = {}) =>
    lookup({
      name: "shell",
      kind: "command",
      arguments: argumentsValue,
      output: longError,
      isError: true,
      status: "failed",
      ...overrides,
    });
  const errorCases: ReadonlyArray<{
    readonly name: string;
    readonly calls: ReadonlyArray<PacingCall>;
    readonly notice: boolean;
  }> = [
    {
      name: "four different arguments with the same long error",
      calls: [
        errorCall('{"a":1}'),
        errorCall('{"a":2}'),
        errorCall('{"a":3}'),
        errorCall('{"a":4}'),
      ],
      notice: true,
    },
    {
      name: "two different argument sets over four calls",
      calls: [
        errorCall('{"a":1}'),
        errorCall('{"a":1}'),
        errorCall('{"a":2}'),
        errorCall('{"a":2}'),
      ],
      notice: true,
    },
    {
      name: "the same arguments repeated",
      calls: [
        errorCall('{"a":1}'),
        errorCall('{"a":1}'),
        errorCall('{"a":1}'),
        errorCall('{"a":1}'),
      ],
      notice: false,
    },
    {
      name: "fewer than four calls",
      calls: [errorCall('{"a":1}'), errorCall('{"a":2}'), errorCall('{"a":3}')],
      notice: false,
    },
    {
      name: "a short error text",
      calls: [
        errorCall('{"a":1}', { output: "Failed." }),
        errorCall('{"a":2}', { output: "Failed." }),
        errorCall('{"a":3}', { output: "Failed." }),
        errorCall('{"a":4}', { output: "Failed." }),
      ],
      notice: false,
    },
    {
      name: "denied calls",
      calls: [
        errorCall('{"a":1}', { status: "denied" }),
        errorCall('{"a":2}', { status: "denied" }),
        errorCall('{"a":3}', { status: "denied" }),
        errorCall('{"a":4}', { status: "denied" }),
      ],
      notice: false,
    },
    {
      name: "a Denied prefix on a failed call",
      calls: [
        errorCall('{"a":1}', { output: `Denied: ${longError}` }),
        errorCall('{"a":2}', { output: `Denied: ${longError}` }),
        errorCall('{"a":3}', { output: `Denied: ${longError}` }),
        errorCall('{"a":4}', { output: `Denied: ${longError}` }),
      ],
      notice: false,
    },
    {
      name: "non-error results",
      calls: [
        errorCall('{"a":1}', { isError: false, status: "completed" }),
        errorCall('{"a":2}', { isError: false, status: "completed" }),
        errorCall('{"a":3}', { isError: false, status: "completed" }),
        errorCall('{"a":4}', { isError: false, status: "completed" }),
      ],
      notice: false,
    },
    {
      name: "errors split across two tools",
      calls: [
        errorCall('{"a":1}', { name: "shell" }),
        errorCall('{"a":2}', { name: "shell" }),
        errorCall('{"a":3}', { name: "other_tool" }),
        errorCall('{"a":4}', { name: "other_tool" }),
      ],
      notice: false,
    },
  ];

  it.each(errorCases)("reports the same-error nudge only for $name", (testCase) => {
    const pacing = makeTurnPacing({ maxSteps: 1_000 });
    for (const [index, call] of testCase.calls.entries()) {
      pacing.observe({ step: index + 1, calls: [call] });
    }
    const nextStep = testCase.calls.length + 1;
    const notice = pacing.notice(nextStep);
    if (testCase.notice) {
      assert.isDefined(notice);
      assert.include(notice, "returned the same error");
      assert.include(notice, "change the approach");
      assert.include(notice, "wait inside one command");
    } else {
      assert.isUndefined(notice);
    }
    assert.isUndefined(pacing.closing(nextStep));
  });

  it("never closes the turn for repeated errors with different arguments", () => {
    const pacing = makeTurnPacing({ maxSteps: 1_000 });
    for (let index = 1; index <= 12; index += 1) {
      pacing.observe({
        step: index,
        calls: [
          lookup({
            name: "shell",
            kind: "command",
            arguments: JSON.stringify({ command: `cmd ${index}` }),
            output: longError,
            isError: true,
            status: "failed",
          }),
        ],
      });
      const notice = pacing.notice(index + 1);
      if (index === 4 || index === 8) {
        assert.isDefined(notice);
        assert.include(notice, "returned the same error");
      } else {
        assert.isUndefined(notice);
      }
      assert.isUndefined(pacing.closing(index + 1));
    }
  });

  const smallLimits: ReadonlyArray<{
    readonly maxSteps: number;
    readonly wrapSteps: ReadonlyArray<number>;
  }> = [
    { maxSteps: 1, wrapSteps: [] },
    { maxSteps: 2, wrapSteps: [] },
    { maxSteps: 3, wrapSteps: [1] },
    { maxSteps: 4, wrapSteps: [2] },
    { maxSteps: 5, wrapSteps: [3] },
    { maxSteps: 6, wrapSteps: [4] },
    { maxSteps: 7, wrapSteps: [5] },
    { maxSteps: 8, wrapSteps: [6] },
    { maxSteps: 9, wrapSteps: [7] },
    { maxSteps: 10, wrapSteps: [8] },
    { maxSteps: 11, wrapSteps: [9, 10] },
    { maxSteps: 12, wrapSteps: [10, 11] },
    { maxSteps: 21, wrapSteps: [19] },
  ];

  it.each(smallLimits)(
    "keeps wrap-up and closing sensible for maxSteps $maxSteps",
    ({ maxSteps, wrapSteps }) => {
      const pacing = makeTurnPacing({ maxSteps });
      for (let step = 1; step <= maxSteps; step += 1) {
        const notice = pacing.notice(step);
        if (maxSteps > 1 && step === maxSteps) {
          assert.equal(pacing.closing(step), "step_limit");
          assert.include(notice ?? "", `reached its limit of ${maxSteps} steps`);
          assert.include(notice ?? "", "No tools can run now");
          assert.include(notice ?? "", "what is done, what is not, and how to go on");
        } else {
          assert.isUndefined(pacing.closing(step));
          if (wrapSteps.includes(step)) {
            const remaining = maxSteps - step + 1;
            assert.include(notice ?? "", `${remaining} steps left in this turn`);
            assert.include(notice ?? "", "Finish the most important remaining work now");
            assert.include(notice ?? "", "The last step is only for the final answer");
          } else {
            assert.isUndefined(notice);
          }
        }
      }
    },
  );

  it("orders notice priority as closing, wrap-up, stuck, then pacing", () => {
    const closing = makeTurnPacing({ maxSteps: 21 });
    const repeated = lookup({ arguments: '{"path":"a.ts"}', output: "same" });
    for (let step = 1; step <= 18; step += 1) {
      closing.observe({ step, calls: [repeated] });
    }
    assert.equal(closing.closing(19), "stuck");
    const closingNotice = closing.notice(19);
    assert.include(closingNotice ?? "", "No tools can run now");
    assert.include(closingNotice ?? "", "same call kept giving the same result");
    assert.notInclude(closingNotice ?? "", "steps left in this turn");

    const wrapUp = makeTurnPacing({ maxSteps: 12 });
    for (let step = 1; step <= 3; step += 1) {
      wrapUp.observe({ step, calls: [repeated] });
    }
    assert.include(wrapUp.notice(4) ?? "", "same result");
    const wrapUpNotice = wrapUp.notice(10);
    assert.include(wrapUpNotice ?? "", "3 steps left in this turn");
    assert.notInclude(wrapUpNotice ?? "", "same result");

    const stuck = makeTurnPacing({ maxSteps: 1_000 });
    for (let step = 1; step <= 2; step += 1) {
      stuck.observe({ step, calls: [repeated] });
    }
    observeLookups(stuck, 12, 3);
    stuck.observe({ step: 15, calls: [repeated] });
    const stuckNotice = stuck.notice(16);
    assert.include(stuckNotice ?? "", "same result");
    assert.notInclude(stuckNotice ?? "", "looking things up");

    const pacingOnly = makeTurnPacing({ maxSteps: 1_000 });
    observeLookups(pacingOnly, 15);
    assert.include(pacingOnly.notice(16) ?? "", "looking things up");
  });
});

describe("entriesWithNotice", () => {
  const notice = `${NOTICE_PREFIX}the notice`;
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly entries: ReadonlyArray<TranscriptEntry>;
    readonly lastText: string;
  }> = [
    {
      name: "a tool entry",
      entries: [
        { role: "user", text: "hi" },
        { role: "assistant", text: "", toolCalls: [], model: "m" },
        {
          role: "tool",
          toolCallId: "c",
          toolName: "read_file",
          output: "tool out",
          isError: false,
        },
      ],
      lastText: "tool out\n\n",
    },
    {
      name: "a user entry",
      entries: [{ role: "user", text: "question" }],
      lastText: "question\n\n",
    },
    {
      name: "a summary entry",
      entries: [{ role: "summary", text: "summary text" }],
      lastText: "summary text\n\n",
    },
    {
      name: "an assistant entry",
      entries: [
        {
          role: "assistant",
          text: "cut",
          toolCalls: [],
          cut: {
            reason: "connection",
            droppedTools: [],
            reasoningHeavy: false,
          },
        },
      ],
      lastText: "cut",
    },
    {
      name: "no entries",
      entries: [],
      lastText: "",
    },
  ];

  it.each(cases)(
    "appends to the last entry without mutating it for $name",
    ({ entries, lastText }) => {
      const before = JSON.stringify(entries);
      const result = entriesWithNotice(entries, notice);
      assert.equal(JSON.stringify(entries), before);
      if (entries.length === 0) {
        assert.deepEqual(result, [{ role: "user", text: notice }]);
        return;
      }
      const lastOriginal = entries[entries.length - 1]!;
      if (lastOriginal.role === "assistant") {
        assert.equal(result.length, entries.length + 1);
        assert.deepEqual(result[result.length - 1], { role: "user", text: notice });
        assert.deepEqual(result.slice(0, -1), entries);
        return;
      }
      assert.equal(result.length, entries.length);
      const lastResult = result[result.length - 1]!;
      if (lastResult.role === "tool" && lastOriginal.role === "tool") {
        assert.equal(lastResult.output, `${lastText}${notice}`);
        assert.equal(lastResult.isError, lastOriginal.isError);
      } else if (lastResult.role === "user" || lastResult.role === "summary") {
        assert.equal(lastResult.text, `${lastText}${notice}`);
      }
    },
  );
});
