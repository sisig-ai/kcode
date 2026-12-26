import { assert, describe, it } from "@effect/vitest";

import {
  assistantWireText,
  cutNotice,
  replayArguments,
  replayArgumentsText,
  replyCut,
} from "./cut.ts";
import type { ReasoningBlock, ReplyCut, TokenUsage, ToolCall } from "./types.ts";

const call = (id: string, name: string, args = '{"a":1}'): ToolCall => ({
  id,
  name,
  arguments: args,
});

const tokens = (
  inputTokens: number,
  outputTokens: number,
  reasoningTokens: number,
): TokenUsage => ({
  inputTokens,
  outputTokens,
  cachedInputTokens: 0,
  reasoningTokens,
});

const redact = (text: string) => text.replaceAll("secret", "[redacted]");

describe("replyCut", () => {
  it("collects redacted, de-duplicated, named, sliced dropped tool names capped at ten", () => {
    const many = Array.from({ length: 12 }, (_, index) => call(`c${index}`, `tool_${index}`));
    const cut = replyCut({
      reason: "connection",
      text: "partial",
      reasoning: [],
      toolCalls: [
        call("a", " secret_call "),
        call("b", "   "),
        call("c", " secret_call "),
        call("d", ""),
        ...many,
      ],
      usage: undefined,
      redact,
    });
    assert.equal(cut.reason, "connection");
    assert.equal(cut.droppedTools.length, 10);
    assert.equal(cut.droppedTools[0], "[redacted]_call");
    assert.equal(cut.droppedTools[1], "an unnamed tool");
    assert.equal(new Set(cut.droppedTools).size, 10);
    assert.isFalse(cut.reasoningHeavy);

    const long = replyCut({
      reason: "output_limit",
      text: "x",
      reasoning: [],
      toolCalls: [call("a", "n".repeat(150))],
      usage: undefined,
      redact: (text) => text,
    });
    assert.equal(long.droppedTools[0], "n".repeat(100));
  });

  it("decides reasoningHeavy from readable reasoning, usage, and a blank output-limit reply", () => {
    const reasoning = (blocks: ReadonlyArray<ReasoningBlock>): ReplyCut =>
      replyCut({
        reason: "output_limit",
        text: "short",
        reasoning: blocks,
        toolCalls: [],
        usage: undefined,
        redact,
      });
    assert.isTrue(
      reasoning([
        { type: "thinking", text: "much longer reasoning than the text" },
        { type: "redacted", data: "opaque" },
      ]).reasoningHeavy,
    );
    assert.isTrue(
      reasoning([{ type: "encrypted", id: "e1", data: "opaque", text: "a long readable summary" }])
        .reasoningHeavy,
    );
    assert.isFalse(reasoning([{ type: "redacted", data: "x".repeat(1_000) }]).reasoningHeavy);
    assert.isTrue(
      replyCut({
        reason: "output_limit",
        text: "short",
        reasoning: [{ type: "redacted", data: "x".repeat(1_000) }],
        toolCalls: [],
        usage: tokens(100, 1_000, 0),
        redact,
      }).reasoningHeavy,
    );

    const withUsage = (usage: TokenUsage) =>
      replyCut({
        reason: "output_limit",
        text: "a complete answer with plenty of text",
        reasoning: [],
        toolCalls: [call("a", "read_file", '{"path":"file.ts"}')],
        usage,
        redact,
      });
    assert.isTrue(withUsage(tokens(100, 100, 60)).reasoningHeavy);
    assert.isFalse(withUsage(tokens(100, 100, 50)).reasoningHeavy);

    assert.isTrue(
      replyCut({
        reason: "output_limit",
        text: "  ",
        reasoning: [],
        toolCalls: [],
        usage: undefined,
        redact,
      }).reasoningHeavy,
    );
    for (const reason of ["empty_reply", "connection"] as const) {
      assert.isFalse(
        replyCut({
          reason,
          text: "",
          reasoning: [{ type: "thinking", text: "x".repeat(1_000) }],
          toolCalls: [],
          usage: tokens(100, 100, 90),
          redact,
        }).reasoningHeavy,
      );
    }
  });
});

describe("cutNotice", () => {
  it("writes the output-limit notice with dropped tools, reasoning, and guidance", () => {
    const notice = cutNotice({
      reason: "output_limit",
      droppedTools: ["write_file", "edit_file"],
      reasoningHeavy: true,
    });
    assert.isTrue(notice.startsWith("[KCode notice, not written by the user] "));
    assert.include(notice, "Your previous reply reached the output token limit and was cut off.");
    assert.include(
      notice,
      "These tool calls were incomplete and did NOT run: write_file, edit_file. Nothing they would have done has happened.",
    );
    assert.include(notice, "Reasoning used most of that reply.");
    assert.include(
      notice,
      "Do not plan again from the beginning. Keep reasoning brief and act now.",
    );
    assert.include(
      notice,
      "If you were writing text, continue from where it stopped and do not repeat it.",
    );
    assert.include(
      notice,
      "Write a large file in parts: create a short skeleton with write_file that has unique placeholder markers, then replace one marker per edit_file call.",
    );

    const plain = cutNotice({
      reason: "output_limit",
      droppedTools: [],
      reasoningHeavy: false,
    });
    assert.notInclude(plain, "These tool calls");
    assert.notInclude(plain, "Reasoning used most");

    const stoppedEarly = cutNotice({
      reason: "output_limit",
      droppedTools: [],
      reasoningHeavy: true,
      stoppedEarly: true,
    });
    assert.include(
      stoppedEarly,
      "KCode stopped your previous reply because it was reasoning for too long.",
    );
    assert.notInclude(stoppedEarly, "reached the output token limit");
  });

  it("writes the empty-reply and connection notices", () => {
    assert.equal(
      cutNotice({ reason: "empty_reply", droppedTools: [], reasoningHeavy: false }),
      "[KCode notice, not written by the user] Your previous reply had no text and no tool call. If the task is not finished, continue it now with a tool call. If it is finished, write the final answer.",
    );
    assert.equal(
      cutNotice({ reason: "connection", droppedTools: [], reasoningHeavy: false }),
      "[KCode notice, not written by the user] The connection dropped before your previous reply finished. The text above is all that arrived, and no tool call from it ran. Continue from there.",
    );
  });
});

describe("assistantWireText", () => {
  it("keeps real text and tool calls, and names empty assistant turns", () => {
    assert.equal(assistantWireText({ role: "assistant", text: "hello", toolCalls: [] }), "hello");
    assert.equal(
      assistantWireText({ role: "assistant", text: " ", toolCalls: [call("a", "shell")] }),
      " ",
    );
    assert.equal(
      assistantWireText({
        role: "assistant",
        text: " ",
        reasoning: [{ type: "thinking", text: "old reasoning only" }],
        toolCalls: [],
      }),
      "[no text in this reply]",
    );
    assert.equal(
      assistantWireText({
        role: "assistant",
        text: "",
        toolCalls: [],
        cut: { reason: "output_limit", droppedTools: [], reasoningHeavy: true },
      }),
      "[reply cut off before any text]",
    );
    assert.equal(
      assistantWireText({
        role: "assistant",
        text: "",
        toolCalls: [],
        cut: { reason: "empty_reply", droppedTools: [], reasoningHeavy: false },
      }),
      "[no text in this reply]",
    );
  });
});

describe("replayArguments", () => {
  it("replays a JSON object as-is and wraps everything else", () => {
    assert.deepEqual(replayArguments(""), {});
    assert.deepEqual(replayArguments("  "), {});
    assert.deepEqual(replayArguments('{"path":"a.ts","count":2}'), {
      path: "a.ts",
      count: 2,
    });
    assert.deepEqual(replayArguments("[1,2]"), { _invalid_arguments: "[1,2]" });
    assert.deepEqual(replayArguments("null"), { _invalid_arguments: "null" });
    assert.deepEqual(replayArguments('{"path":'), { _invalid_arguments: '{"path":' });
    const huge = "z".repeat(600);
    assert.deepEqual(replayArguments(huge), { _invalid_arguments: "z".repeat(500) });

    assert.equal(replayArgumentsText(' {"a":1} '), ' {"a":1} ');
    assert.equal(replayArgumentsText(""), "{}");
    assert.equal(replayArgumentsText("[1,2]"), '{"_invalid_arguments":"[1,2]"}');
    assert.equal(replayArgumentsText('{"a":'), '{"_invalid_arguments":"{\\"a\\":"}');
  });
});
