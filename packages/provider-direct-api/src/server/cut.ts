import type {
  ReasoningBlock,
  Redact,
  ReplyCut,
  TokenUsage,
  ToolCall,
  TranscriptEntry,
} from "./types.ts";

const MAX_DROPPED_TOOLS = 10;
const MAX_TOOL_NAME_CHARACTERS = 100;
const UNNAMED_TOOL = "an unnamed tool";
const INVALID_ARGUMENTS_LIMIT = 500;
export const NOTICE_PREFIX = "[KCode notice, not written by the user] ";

export const replyCut = (input: {
  readonly reason: ReplyCut["reason"];
  readonly text: string;
  readonly reasoning: ReadonlyArray<ReasoningBlock>;
  readonly toolCalls: ReadonlyArray<ToolCall>;
  readonly usage: TokenUsage | undefined;
  readonly redact: Redact;
  readonly stoppedEarly?: boolean;
}): ReplyCut => {
  const droppedTools: Array<string> = [];
  const seen = new Set<string>();
  for (const call of input.toolCalls) {
    if (droppedTools.length >= MAX_DROPPED_TOOLS) break;
    const redacted = input.redact(call.name).trim();
    const name = (redacted.length === 0 ? UNNAMED_TOOL : redacted).slice(
      0,
      MAX_TOOL_NAME_CHARACTERS,
    );
    if (seen.has(name)) continue;
    seen.add(name);
    droppedTools.push(name);
  }
  let reasoningHeavy = input.stoppedEarly === true;
  if (input.reason === "output_limit") {
    let reasoningCharacters = 0;
    for (const block of input.reasoning) {
      if (block.type === "thinking") reasoningCharacters += block.text.length;
      else if (block.type === "encrypted") reasoningCharacters += block.text.length;
    }
    let toolArgumentCharacters = 0;
    for (const call of input.toolCalls) toolArgumentCharacters += call.arguments.length;
    const visibleCharacters = input.text.length + toolArgumentCharacters;
    if (input.stoppedEarly !== true) {
      reasoningHeavy =
        reasoningCharacters > visibleCharacters ||
        (input.usage !== undefined && input.usage.reasoningTokens > input.usage.outputTokens / 2) ||
        (input.usage !== undefined && input.usage.outputTokens > visibleCharacters * 2) ||
        (input.text.trim().length === 0 && input.toolCalls.length === 0);
    }
  }
  return {
    reason: input.reason,
    droppedTools,
    reasoningHeavy,
    ...(input.stoppedEarly === true ? { stoppedEarly: true } : {}),
  };
};

export const cutNotice = (cut: ReplyCut): string => {
  const sentences: Array<string> = [];
  switch (cut.reason) {
    case "output_limit": {
      sentences.push(
        cut.stoppedEarly === true
          ? "KCode stopped your previous reply because it was reasoning for too long."
          : "Your previous reply reached the output token limit and was cut off.",
      );
      if (cut.droppedTools.length > 0) {
        sentences.push(
          `These tool calls were incomplete and did NOT run: ${cut.droppedTools.join(", ")}. Nothing they would have done has happened.`,
        );
      }
      if (cut.reasoningHeavy && cut.stoppedEarly !== true) {
        sentences.push("Reasoning used most of that reply.");
      }
      sentences.push(
        "Do not plan again from the beginning. Keep reasoning brief and act now. If you were writing text, continue from where it stopped and do not repeat it. Write a large file in parts: create a short skeleton with write_file that has unique placeholder markers, then replace one marker per edit_file call.",
      );
      break;
    }
    case "empty_reply":
      sentences.push(
        "Your previous reply had no text and no tool call. If the task is not finished, continue it now with a tool call. If it is finished, write the final answer.",
      );
      break;
    case "connection":
      sentences.push(
        "The connection dropped before your previous reply finished. The text above is all that arrived, and no tool call from it ran. Continue from there.",
      );
      break;
  }
  return `${NOTICE_PREFIX}${sentences.join(" ")}`;
};

export const assistantWireText = (
  entry: Extract<TranscriptEntry, { readonly role: "assistant" }>,
): string => {
  if (entry.text.trim().length > 0 || entry.toolCalls.length > 0) return entry.text;
  return entry.cut?.reason === "output_limit"
    ? "[reply cut off before any text]"
    : "[no text in this reply]";
};

// Some endpoints parse arguments in history and reject the whole request with HTTP 400 when they are not a JSON object.
export const replayArguments = (raw: string): Record<string, unknown> => {
  if (raw.trim().length === 0) return {};
  return parseArgumentsObject(raw) ?? { _invalid_arguments: raw.slice(0, INVALID_ARGUMENTS_LIMIT) };
};

export const replayArgumentsText = (raw: string): string =>
  parseArgumentsObject(raw) === undefined ? JSON.stringify(replayArguments(raw)) : raw;

const parseArgumentsObject = (raw: string): Record<string, unknown> | undefined => {
  if (raw.trim().length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Not JSON; the caller reports it as invalid arguments.
  }
  return undefined;
};
