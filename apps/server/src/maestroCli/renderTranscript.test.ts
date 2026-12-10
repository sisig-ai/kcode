import { describe, expect, it } from "vite-plus/test";

import {
  RUN_STOPPED_BY_PROVIDER_REASON,
  RUN_STOPPED_BY_USER_REASON,
  type OrchestrationV2TurnItem,
} from "@kcode/contracts";

import { makeStyle, stripAnsi } from "./ansi.ts";
import {
  compactArgs,
  renderEntry,
  renderFooter,
  renderHeader,
  renderSpinnerLine,
} from "./renderTranscript.ts";

const plain = makeStyle(false);
const styled = makeStyle(true);

function entry(fields: Record<string, unknown>): OrchestrationV2TurnItem {
  return {
    id: "item-1",
    threadId: "thread-1",
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: null,
    ...fields,
  } as unknown as OrchestrationV2TurnItem;
}

const stripped = (lines: string[]): string[] => lines.map((line) => stripAnsi(line));
const renderPlain = (item: OrchestrationV2TurnItem, verbose = false): string[] =>
  stripped(renderEntry(item, { width: 60, style: plain, verbose }));

describe("renderEntry messages", () => {
  it("renders user and assistant messages Claude-style", () => {
    expect(renderPlain(entry({ type: "user_message", text: "hello there" }))).toEqual([
      "❯ hello there",
    ]);
    const assistant = renderPlain(
      entry({ type: "assistant_message", text: "# Answer\n\nIt is **four**.", streaming: false }),
    );
    expect(assistant[0]).toBe("⏺ # Answer");
    expect(assistant.join("\n")).toContain("It is four.");
  });

  it("renders reasoning as a one-liner unless verbose", () => {
    const reasoning = entry({
      type: "reasoning",
      text: "secret chain of thought",
      streaming: true,
    });
    expect(renderPlain(reasoning)).toEqual(["✻ Thinking…"]);
    const verboseLines = renderPlain(reasoning, true);
    expect(verboseLines[0]).toBe("✻ secret chain of thought");
  });
});

describe("renderEntry tools", () => {
  it("renders a dynamic tool compactly and verbosely", () => {
    const tool = entry({
      type: "dynamic_tool",
      toolName: "kcode_thread_list",
      input: { projectId: "kcode", veryLongOption: "x".repeat(80) },
      output: "first\nsecond\nthird\nfourth\nfifth",
    });
    const compact = renderPlain(tool);
    expect(compact[0]).toContain('kcode_thread_list(projectId: "kcode"');
    expect(compact[0]).toContain("…");
    expect(compact.join("\n")).toContain("⎿ first");
    expect(compact.join("\n")).toContain("… +2 lines");
    expect(compact.join("\n")).not.toContain("fifth");

    const verboseLines = renderPlain(tool, true);
    expect(verboseLines.join("\n")).toContain("fifth");
    expect(verboseLines.join("\n")).not.toContain("… +2 lines");
  });

  it("renders command execution with its exit code", () => {
    const lines = renderPlain(
      entry({
        type: "command_execution",
        input: "ls -la",
        output: "a.txt\nb.txt",
        exitCode: 0,
      }),
    );
    expect(lines[0]).toBe("⏺ Bash(ls -la)");
    expect(lines.join("\n")).toContain("a.txt");
    expect(lines.join("\n")).toContain("exit 0");
  });

  it("colours a failed tool red", () => {
    const lines = renderEntry(
      entry({ type: "dynamic_tool", toolName: "explode", input: {}, status: "failed" }),
      { width: 40, style: styled, verbose: false },
    );
    expect(lines[0]).toContain("\x1b[31m");
  });

  it("renders file changes, search, todos and errors", () => {
    const change = renderPlain(
      entry({ type: "file_change", fileName: "a.ts", additions: 3, deletions: 1 }),
    );
    expect(change[0]).toContain("Edit(a.ts)");
    expect(change.join("\n")).toContain("+3 -1");

    const todos = renderPlain(
      entry({
        type: "todo_list",
        planId: "plan-1",
        steps: [
          { id: "s1", text: "first", status: "completed" },
          { id: "s2", text: "second", status: "running" },
        ],
      }),
    );
    expect(todos.join("\n")).toContain("☑ first");
    expect(todos.join("\n")).toContain("◉ second");

    const error = renderPlain(
      entry({
        type: "error",
        failure: { class: "provider_error", message: "boom", code: null, retryable: null },
      }),
    );
    expect(error[0]).toBe("✕ boom");
  });

  it("hides unknown types normally and shows one compact line verbosely", () => {
    expect(renderPlain(entry({ type: "mystery_thing" }))).toEqual([]);
    const verboseLines = renderPlain(entry({ type: "mystery_thing" }), true);
    expect(verboseLines).toHaveLength(1);
    expect(verboseLines[0]).toContain("mystery_thing");
    expect(verboseLines[0]).not.toContain("{");
  });

  it("hides checkpoints normally and shows one dim line verbosely", () => {
    const checkpoint = entry({
      type: "checkpoint",
      checkpointId: "cp-1",
      scopeId: "scope-1",
      files: [
        { path: "a.ts", kind: "modified", additions: 1, deletions: 0 },
        { path: "b.ts", kind: "modified", additions: 2, deletions: 1 },
      ],
    });
    expect(renderPlain(checkpoint)).toEqual([]);
    expect(renderPlain(checkpoint, true)).toEqual(["· checkpoint (2 files)"]);
  });

  it("renders interrupts as one dim line keeping the reason distinction", () => {
    expect(
      renderPlain(entry({ type: "run_interrupt_result", message: RUN_STOPPED_BY_USER_REASON })),
    ).toEqual(["  ⎿ Interrupted by user"]);
    expect(
      renderPlain(
        entry({ type: "run_interrupt_request", message: RUN_STOPPED_BY_PROVIDER_REASON }),
      ),
    ).toEqual(["  ⎿ Interrupted by the provider"]);
    expect(renderPlain(entry({ type: "run_interrupt_result", message: "Force stopped" }))).toEqual([
      "  ⎿ Interrupted: Force stopped",
    ]);
  });

  it("shows nothing for omitted tool output normally, exit code only when non-zero", () => {
    const omittedCommand = entry({
      type: "command_execution",
      input: "ls",
      outputOmitted: true,
      exitCode: 0,
    });
    expect(renderPlain(omittedCommand)).toEqual(["⏺ Bash(ls)"]);
    const failedCommand = entry({
      type: "command_execution",
      input: "ls",
      outputOmitted: true,
      exitCode: 2,
    });
    expect(renderPlain(failedCommand).join("\n")).toContain("exit 2");
    const omittedTool = entry({
      type: "dynamic_tool",
      toolName: "lookup",
      input: {},
      outputOmitted: true,
    });
    const toolLines = renderPlain(omittedTool);
    expect(toolLines).toHaveLength(1);
    expect(toolLines.join("\n")).not.toContain("(output omitted)");
  });

  it("renders lazily fetched verbose output under the tool line", () => {
    const omittedTool = entry({
      type: "dynamic_tool",
      toolName: "lookup",
      input: {},
      outputOmitted: true,
    });
    const lines = stripped(
      renderEntry(omittedTool, {
        width: 60,
        style: plain,
        verbose: true,
        resolvedOutput: "fetched body",
      }),
    );
    expect(lines.join("\n")).toContain("⎿ fetched body");
  });
});

describe("compactArgs", () => {
  it("formats entries and truncates to the width", () => {
    expect(compactArgs({ projectId: "kcode", count: 2 }, 60)).toBe('projectId: "kcode", count: 2');
    expect(compactArgs({ long: "x".repeat(50) }, 12)).toHaveLength(12);
    expect(compactArgs(null, 10)).toBe("");
  });
});

describe("chrome rendering", () => {
  it("renders the rounded header box within the width", () => {
    const lines = stripped(
      renderHeader({
        title: "KCode Maestro",
        serverLabel: "http://127.0.0.1:3773 (local)",
        model: "Claude Fable 5.2",
        advisor: "auto",
        mode: "full-access",
        width: 50,
        style: plain,
      }),
    );
    expect(lines[0]).toMatch(/^╭─+╮$/);
    expect(lines.at(-1)).toMatch(/^╰─+╯$/);
    expect(lines.join("\n")).toContain("KCode Maestro");
    expect(lines.join("\n")).toContain("server");
    expect(lines.join("\n")).toContain("full-access");
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(50);
  });

  it("renders footer and spinner lines", () => {
    expect(
      stripAnsi(
        renderFooter({
          model: "fable-5-2",
          advisor: "auto",
          server: "127.0.0.1:3773",
          mode: "full-access",
          width: 80,
          style: plain,
        }),
      ),
    ).toBe("fable-5-2 · advisor auto · 127.0.0.1:3773 · full-access · ? for shortcuts");
    expect(
      stripAnsi(
        renderSpinnerLine({ frame: "✳", label: "Thinking…", elapsedSeconds: 4, style: plain }),
      ),
    ).toBe("✳ Thinking… (4s · esc to interrupt)");
    expect(
      stripAnsi(
        renderFooter({
          model: "fable-5-2",
          advisor: "auto",
          server: "127.0.0.1:3773",
          mode: "full-access",
          width: 56,
          style: plain,
        }),
      ),
    ).toBe("fable-5-2 · advisor auto · 127.0.0.1:3773 · full-access");
  });

  it("drops footer hint, then advisor, then mode and server before the model", () => {
    const footerAt = (width: number): string =>
      stripAnsi(
        renderFooter({
          model: "m",
          advisor: "auto",
          server: "srv",
          mode: "full",
          width,
          style: plain,
        }),
      );
    expect(footerAt(47)).toBe("m · advisor auto · srv · full · ? for shortcuts");
    expect(footerAt(46)).toBe("m · advisor auto · srv · full");
    expect(footerAt(28)).toBe("m · srv · full");
    expect(footerAt(13)).toBe("m · srv");
    expect(footerAt(6)).toBe("m");
  });
});
