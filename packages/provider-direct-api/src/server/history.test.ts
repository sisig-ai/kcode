import { assert, describe, it } from "@effect/vitest";

import {
  INTERRUPTED_TOOL_OUTPUT,
  decodeTranscriptEntry,
  encodeTranscriptEntry,
  entriesFromTranscriptRows,
  imageUnavailableText,
  modelView,
  repairHistory,
  transcriptRowsForEntries,
} from "./history.ts";
import type { TranscriptEntry } from "./types.ts";

const toolCall = (id: string, name = "read_file") => ({
  id,
  name,
  arguments: '{"path":"a.txt"}',
});

const assistant = (
  toolCalls: ReadonlyArray<{ id: string; name: string; arguments: string }>,
  text = "",
): TranscriptEntry => ({
  role: "assistant",
  text,
  toolCalls,
});

const toolResult = (
  toolCallId: string,
  output = "ok",
  isError = false,
  toolName = "read_file",
): TranscriptEntry => ({
  role: "tool",
  toolCallId,
  toolName,
  output,
  isError,
});

describe("repairHistory", () => {
  it("adds an interrupted result for each missing call in call order and drops duplicates", () => {
    const entries: ReadonlyArray<TranscriptEntry> = [
      { role: "user", text: "go" },
      assistant([toolCall("call_a"), toolCall("call_b"), toolCall("call_c")]),
      toolResult("call_b", "second"),
      toolResult("call_b", "duplicate"),
      toolResult("call_other", "orphan"),
    ];
    assert.deepEqual(repairHistory(entries), [
      { role: "user", text: "go" },
      assistant([toolCall("call_a"), toolCall("call_b"), toolCall("call_c")]),
      toolResult("call_a", INTERRUPTED_TOOL_OUTPUT, true),
      toolResult("call_b", "second"),
      toolResult("call_c", INTERRUPTED_TOOL_OUTPUT, true),
    ]);
  });

  it("drops tool entries that do not directly follow an assistant entry", () => {
    const entries: ReadonlyArray<TranscriptEntry> = [
      toolResult("call_a", "leading orphan"),
      { role: "user", text: "hi" },
      toolResult("call_a", "after user"),
      assistant([]),
      toolResult("call_a", "after assistant without calls"),
      assistant([toolCall("call_a")]),
      toolResult("call_a", "matched"),
    ];
    assert.deepEqual(repairHistory(entries), [
      { role: "user", text: "hi" },
      assistant([]),
      assistant([toolCall("call_a")]),
      toolResult("call_a", "matched"),
    ]);
  });

  it("matches results only to the directly preceding assistant entry", () => {
    const entries: ReadonlyArray<TranscriptEntry> = [
      assistant([toolCall("call_a")], "first"),
      assistant([toolCall("call_a")], "second"),
      toolResult("call_a", "second result"),
    ];
    assert.deepEqual(repairHistory(entries), [
      assistant([toolCall("call_a")], "first"),
      toolResult("call_a", INTERRUPTED_TOOL_OUTPUT, true),
      assistant([toolCall("call_a")], "second"),
      toolResult("call_a", "second result"),
    ]);
  });

  it("keeps valid history unchanged", () => {
    const entries: ReadonlyArray<TranscriptEntry> = [
      { role: "user", text: "read" },
      assistant([toolCall("call_a")], "one moment"),
      toolResult("call_a", "content"),
      assistant([], "done"),
    ];
    assert.deepEqual(repairHistory(entries), entries);
  });

  it("keeps summary entries and drops tool entries that follow one", () => {
    const entries: ReadonlyArray<TranscriptEntry> = [
      { role: "summary", text: "earlier work", beforeTokens: 100, afterTokens: 20 },
      { role: "user", text: "next" },
      { role: "summary", text: "latest" },
      toolResult("call_a", "orphan"),
    ];
    assert.deepEqual(repairHistory(entries), entries.slice(0, 3));
  });
});

describe("modelView", () => {
  it("starts at the last summary and includes it", () => {
    const entries: ReadonlyArray<TranscriptEntry> = [
      { role: "user", text: "old" },
      { role: "summary", text: "first", beforeTokens: 500 },
      { role: "summary", text: "second", afterTokens: 120 },
      { role: "user", text: "new" },
    ];
    const view = modelView(entries);
    assert.equal(view.start, 2);
    assert.deepEqual(view.entries, entries.slice(2));
  });

  it("starts at zero when there is no summary", () => {
    const entries: ReadonlyArray<TranscriptEntry> = [
      { role: "user", text: "hello" },
      assistant([], "hi"),
    ];
    assert.deepEqual(modelView(entries), { start: 0, entries });
  });

  it("names an unavailable image", () => {
    assert.equal(
      imageUnavailableText({
        key: "attachment:1",
        name: "diagram.png",
        mimeType: "image/png",
        sizeBytes: 10,
      }),
      "[Image diagram.png is not available to this model.]",
    );
  });
});

describe("transcript rows", () => {
  it("round-trips entries through JSON schema payloads", () => {
    const entries: ReadonlyArray<TranscriptEntry> = [
      { role: "user", text: "hello" },
      {
        role: "assistant",
        text: "thinking out loud",
        reasoning: [
          { type: "thinking", text: "why", signature: "sig" },
          { type: "redacted", data: "opaque" },
        ],
        toolCalls: [toolCall("call_a")],
        model: "served-model",
      },
      toolResult("call_a", "output", true, "shell"),
    ];
    const rows = transcriptRowsForEntries("native-turn-1", entries);
    assert.isTrue(rows.every((row) => row.nativeTurnId === "native-turn-1"));
    assert.isTrue(rows.every((row) => JSON.parse(JSON.stringify(row)) !== undefined));
    assert.deepEqual(entriesFromTranscriptRows(rows), entries);
    assert.deepEqual(decodeTranscriptEntry(encodeTranscriptEntry(entries[0]!)), entries[0]);
  });

  it("round-trips a reply cut and decodes rows saved without one", () => {
    const cut = {
      reason: "output_limit",
      droppedTools: ["write_file", "edit_file"],
      reasoningHeavy: true,
    } as const;
    const entry: TranscriptEntry = {
      role: "assistant",
      text: "partial",
      toolCalls: [toolCall("call_a")],
      cut,
    };
    assert.deepEqual(decodeTranscriptEntry(encodeTranscriptEntry(entry)), entry);
    const legacy = decodeTranscriptEntry({
      role: "assistant",
      text: "old reply",
      toolCalls: [],
    });
    assert.equal(legacy.role, "assistant");
    if (legacy.role === "assistant") assert.isUndefined(legacy.cut);
  });

  it("rejects malformed payloads", () => {
    assert.throws(() => decodeTranscriptEntry({ role: "assistant", text: "missing calls" }));
  });

  it("round-trips images, encrypted reasoning, and summaries", () => {
    const image = {
      key: "attachment:img-1",
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 1200,
    };
    const toolImage = {
      key: "sha256:0123456789abcdef",
      name: "rendered.webp",
      mimeType: "image/webp",
      sizeBytes: 48,
    };
    const entries: ReadonlyArray<TranscriptEntry> = [
      { role: "user", text: "what is this?", images: [image] },
      {
        role: "assistant",
        text: "checking",
        reasoning: [
          { type: "thinking", text: "think", signature: "sig" },
          { type: "redacted", data: "opaque" },
          { type: "encrypted", id: "rs_1", data: "cipher", text: "visible summary" },
        ],
        toolCalls: [toolCall("call_a", "shell")],
        model: "served-model",
      },
      {
        role: "tool",
        toolCallId: "call_a",
        toolName: "shell",
        output: "output",
        isError: false,
        images: [toolImage],
      },
      { role: "summary", text: "Earlier work.", beforeTokens: 5000, afterTokens: 900 },
      { role: "summary", text: "Only text." },
    ];
    const rows = transcriptRowsForEntries("native-turn-2", entries);
    assert.deepEqual(entriesFromTranscriptRows(rows), entries);
    for (const entry of entries) {
      assert.deepEqual(decodeTranscriptEntry(encodeTranscriptEntry(entry)), entry);
    }
  });

  it("decodes persisted rows written before images, summaries, and encrypted reasoning", () => {
    const oldRows: ReadonlyArray<TranscriptEntry> = [
      { role: "user", text: "hello" },
      {
        role: "assistant",
        text: "working",
        reasoning: [
          { type: "thinking", text: "why", signature: "sig" },
          { type: "redacted", data: "opaque" },
        ],
        toolCalls: [toolCall("call_a")],
        model: "served-model",
      },
      {
        role: "tool",
        toolCallId: "call_a",
        toolName: "shell",
        output: "ok",
        isError: false,
      },
    ];
    assert.deepEqual(oldRows.map(decodeTranscriptEntry), oldRows);
  });
});
