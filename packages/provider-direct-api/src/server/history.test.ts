import { assert, describe, it } from "@effect/vitest";

import {
  INTERRUPTED_TOOL_OUTPUT,
  decodeTranscriptEntry,
  encodeTranscriptEntry,
  entriesFromTranscriptRows,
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

  it("rejects malformed payloads", () => {
    assert.throws(() => decodeTranscriptEntry({ role: "assistant", text: "missing calls" }));
  });
});
