import type { ProviderTranscriptRow } from "@kcode/provider-core/server/ProviderHost";
import * as Schema from "effect/Schema";

import type { ToolCall, TranscriptEntry } from "./types.ts";

export const INTERRUPTED_TOOL_OUTPUT =
  "This tool call was interrupted before it finished. Its effects are unknown.";

const ToolCallSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  arguments: Schema.String,
});

const ReasoningBlockSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("thinking"),
    text: Schema.String,
    signature: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("redacted"),
    data: Schema.String,
  }),
]);

export const TranscriptEntrySchema: Schema.Codec<TranscriptEntry> = Schema.Union([
  Schema.Struct({
    role: Schema.Literal("user"),
    text: Schema.String,
  }),
  Schema.Struct({
    role: Schema.Literal("assistant"),
    text: Schema.String,
    reasoning: Schema.optional(Schema.Array(ReasoningBlockSchema)),
    toolCalls: Schema.Array(ToolCallSchema),
    model: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    role: Schema.Literal("tool"),
    toolCallId: Schema.String,
    toolName: Schema.String,
    output: Schema.String,
    isError: Schema.Boolean,
  }),
]) as unknown as Schema.Codec<TranscriptEntry>;

const encodeEntry = Schema.encodeSync(TranscriptEntrySchema);
const decodeEntry = Schema.decodeUnknownSync(TranscriptEntrySchema);

export const encodeTranscriptEntry = (entry: TranscriptEntry): unknown => encodeEntry(entry);

export const decodeTranscriptEntry = (payload: unknown): TranscriptEntry => decodeEntry(payload);

export const transcriptRowsForEntries = (
  nativeTurnId: string,
  entries: ReadonlyArray<TranscriptEntry>,
): ReadonlyArray<ProviderTranscriptRow> =>
  entries.map((entry) => ({ nativeTurnId, payload: encodeTranscriptEntry(entry) }));

export const entriesFromTranscriptRows = (
  rows: ReadonlyArray<ProviderTranscriptRow>,
): ReadonlyArray<TranscriptEntry> => rows.map((row) => decodeTranscriptEntry(row.payload));

type AssistantEntry = Extract<TranscriptEntry, { readonly role: "assistant" }>;
type ToolEntry = Extract<TranscriptEntry, { readonly role: "tool" }>;

const interruptedResult = (call: ToolCall): ToolEntry => ({
  role: "tool",
  toolCallId: call.id,
  toolName: call.name,
  output: INTERRUPTED_TOOL_OUTPUT,
  isError: true,
});

const repairToolRun = (
  assistant: AssistantEntry,
  following: ReadonlyArray<ToolEntry>,
): ReadonlyArray<ToolEntry> => {
  const unused = [...following];
  const repaired: Array<ToolEntry> = [];
  for (const call of assistant.toolCalls) {
    const index = unused.findIndex((entry) => entry.toolCallId === call.id);
    if (index === -1) {
      repaired.push(interruptedResult(call));
    } else {
      repaired.push(unused.splice(index, 1)[0]!);
    }
  }
  return repaired;
};

/**
 * Makes tool results valid for replay: every assistant tool call gets one
 * result in call order, and orphan or duplicate tool entries are dropped.
 */
export const repairHistory = (
  entries: ReadonlyArray<TranscriptEntry>,
): ReadonlyArray<TranscriptEntry> => {
  const repaired: Array<TranscriptEntry> = [];
  let index = 0;
  while (index < entries.length) {
    const entry = entries[index]!;
    index += 1;
    if (entry.role === "user") {
      repaired.push(entry);
      continue;
    }
    if (entry.role === "tool") continue;
    repaired.push(entry);
    const following: Array<ToolEntry> = [];
    while (index < entries.length && entries[index]!.role === "tool") {
      following.push(entries[index]! as ToolEntry);
      index += 1;
    }
    repaired.push(...repairToolRun(entry, following));
  }
  return repaired;
};
