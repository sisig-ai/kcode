// oxlint-disable-next-line effecttsgo/node-builtin-import -- tool call ids need synchronous randomness in the decoder.
import * as NodeCrypto from "node:crypto";
import type {
  ImageData,
  ModelRequest,
  ReasoningBlock,
  StopReason,
  TokenUsage,
  ToolCall,
  WireEvent,
} from "../types.ts";
import { assistantWireText, cutNotice, replayArgumentsText } from "../cut.ts";
import { imageDataUri, joinBlankLine, joinTextParts, resolveImageRefs } from "./http.ts";
import type { SseEventData, StreamDecoder } from "./http.ts";

const generateCallId = (): string => `call_${NodeCrypto.randomBytes(12).toString("hex")}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const reasoningText = (blocks: ReadonlyArray<ReasoningBlock> | undefined): string =>
  blocks === undefined
    ? ""
    : blocks
        .filter(
          (block): block is Extract<ReasoningBlock, { readonly type: "thinking" }> =>
            block.type === "thinking",
        )
        .map((block) => block.text)
        .join("");

export type MaxTokensField = "max_tokens" | "max_completion_tokens";

export interface BuildOpenAIOptions {
  readonly maxTokensField?: MaxTokensField;
}

export const buildOpenAIRequest = (
  request: ModelRequest,
  options?: BuildOpenAIOptions,
): Record<string, unknown> => {
  const messages: Array<Record<string, unknown>> = [];
  const pendingToolImages: Array<ImageData> = [];
  const lastMessage = () => messages[messages.length - 1];

  const pushUserContent = (content: string | Array<Record<string, unknown>>) => {
    const previous = lastMessage();
    if (previous === undefined || previous.role !== "user") {
      messages.push({ role: "user", content });
      return;
    }
    const previousContent = previous.content;
    if (typeof previousContent === "string" && typeof content === "string") {
      previous.content = joinBlankLine(previousContent, content);
      return;
    }
    const previousParts =
      typeof previousContent === "string"
        ? previousContent.length === 0
          ? []
          : [{ type: "text", text: previousContent }]
        : Array.isArray(previousContent)
          ? previousContent
          : [];
    const nextParts =
      typeof content === "string"
        ? content.length === 0
          ? []
          : [{ type: "text", text: content }]
        : content;
    previous.content = [...previousParts, ...nextParts];
  };

  const pushAssistantMessage = (message: Record<string, unknown>) => {
    const previous = lastMessage();
    if (
      previous !== undefined &&
      previous.role === "assistant" &&
      previous.tool_calls === undefined
    ) {
      const previousText = typeof previous.content === "string" ? previous.content : "";
      const messageText = typeof message.content === "string" ? message.content : "";
      const mergedText = joinBlankLine(previousText, messageText);
      previous.content =
        mergedText.length > 0 ? mergedText : message.tool_calls === undefined ? "" : null;
      if (message.tool_calls !== undefined) previous.tool_calls = message.tool_calls;
      if (typeof message.reasoning_content === "string") {
        const previousReasoning =
          typeof previous.reasoning_content === "string" ? previous.reasoning_content : "";
        previous.reasoning_content = joinBlankLine(previousReasoning, message.reasoning_content);
      }
      return;
    }
    messages.push(message);
  };

  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return;
    pushUserContent(
      pendingToolImages.map((image) => ({
        type: "image_url",
        image_url: { url: imageDataUri(image) },
      })),
    );
    pendingToolImages.length = 0;
  };
  if (request.system.length > 0) {
    messages.push({ role: "system", content: request.system });
  }
  for (let index = 0; index < request.entries.length; index += 1) {
    const entry = request.entries[index];
    if (entry === undefined) continue;
    if (entry.role === "user") {
      flushToolImages();
      const resolved = resolveImageRefs(entry.images, request.images);
      const content = joinTextParts(entry.text, resolved.missingText);
      if (resolved.images.length === 0) {
        pushUserContent(content);
      } else {
        const parts: Array<Record<string, unknown>> = [];
        if (content.length > 0) parts.push({ type: "text", text: content });
        for (const image of resolved.images) {
          parts.push({ type: "image_url", image_url: { url: imageDataUri(image) } });
        }
        pushUserContent(parts);
      }
      continue;
    }
    if (entry.role === "summary") {
      flushToolImages();
      pushUserContent(entry.text);
      continue;
    }
    if (entry.role === "tool") {
      const resolved = resolveImageRefs(entry.images, request.images);
      messages.push({
        role: "tool",
        tool_call_id: entry.toolCallId,
        content: joinTextParts(entry.output, resolved.missingText),
      });
      for (const image of resolved.images) pendingToolImages.push(image);
      continue;
    }
    flushToolImages();
    const text = assistantWireText(entry);
    const message: Record<string, unknown> = {
      role: "assistant",
      content: text === "" && entry.toolCalls.length > 0 ? null : text,
    };
    const reasoning =
      index >= request.currentTurnStart && entry.cut === undefined
        ? reasoningText(entry.reasoning)
        : "";
    if (reasoning.length > 0) message.reasoning_content = reasoning;
    if (entry.toolCalls.length > 0) {
      message.tool_calls = entry.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: replayArgumentsText(call.arguments) },
      }));
    }
    pushAssistantMessage(message);
    if (entry.cut !== undefined) {
      pushUserContent(cutNotice(entry.cut));
    }
  }
  flushToolImages();

  const body: Record<string, unknown> = {
    model: request.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
    if (request.toolChoice === "none") body.tool_choice = "none";
  }
  if (request.maxOutputTokens !== undefined) {
    body[options?.maxTokensField ?? "max_tokens"] = request.maxOutputTokens;
  }
  if (request.effort !== undefined && request.effort.length > 0) {
    body.reasoning_effort = request.effort;
  }
  return body;
};

const mapStopReason = (reason: string): StopReason =>
  reason === "stop"
    ? "stop"
    : reason === "tool_calls" || reason === "function_call"
      ? "tool_calls"
      : reason === "length"
        ? "length"
        : reason === "content_filter"
          ? "content_filter"
          : "unknown";

const parseUsage = (value: unknown): TokenUsage | undefined => {
  if (!isRecord(value)) return undefined;
  const input = finiteNumber(value.prompt_tokens) ?? finiteNumber(value.input_tokens);
  const output = finiteNumber(value.completion_tokens) ?? finiteNumber(value.output_tokens);
  if (input === undefined && output === undefined) return undefined;
  const promptDetails = isRecord(value.prompt_tokens_details)
    ? value.prompt_tokens_details
    : undefined;
  const completionDetails = isRecord(value.completion_tokens_details)
    ? value.completion_tokens_details
    : undefined;
  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    cachedInputTokens:
      finiteNumber(promptDetails?.cached_tokens) ??
      finiteNumber(value.prompt_cache_hit_tokens) ??
      0,
    reasoningTokens:
      finiteNumber(completionDetails?.reasoning_tokens) ??
      finiteNumber(value.reasoning_tokens) ??
      0,
  };
};

interface PendingToolCall {
  id: string;
  generatedId: boolean;
  name: string;
  arguments: string;
}

export const createOpenAIDecoder = (): StreamDecoder => {
  let modelSent = false;
  let text = "";
  let reasoning = "";
  let finishSeen = false;
  let stopReason: StopReason = "unknown";
  let usage: TokenUsage | undefined;
  let doneEmitted = false;
  const calls: Array<PendingToolCall> = [];
  const callsByIndex = new Map<number, PendingToolCall>();

  const startCall = (
    index: number | undefined,
    providedId: string | undefined,
  ): PendingToolCall => {
    const call: PendingToolCall = {
      id: providedId ?? generateCallId(),
      generatedId: providedId === undefined,
      name: "",
      arguments: "",
    };
    calls.push(call);
    if (index !== undefined) callsByIndex.set(index, call);
    return call;
  };

  const resolveCall = (
    index: number | undefined,
    providedId: string | undefined,
  ): PendingToolCall => {
    if (index !== undefined) {
      const existing = callsByIndex.get(index);
      if (existing === undefined) return startCall(index, providedId);
      if (providedId === undefined || existing.generatedId || existing.id.length === 0) {
        if (providedId !== undefined) {
          existing.id = providedId;
          existing.generatedId = false;
        }
        return existing;
      }
      return providedId === existing.id ? existing : startCall(index, providedId);
    }
    const existing = calls[calls.length - 1];
    if (existing === undefined) return startCall(undefined, providedId);
    if (providedId === undefined) return existing;
    if (existing.generatedId || existing.id.length === 0) {
      existing.id = providedId;
      existing.generatedId = false;
      return existing;
    }
    return providedId === existing.id ? existing : startCall(undefined, providedId);
  };

  const buildDone = (): WireEvent => {
    const toolCalls: Array<ToolCall> = calls.map((call) => ({
      id: call.id,
      name: call.name,
      arguments: call.arguments,
    }));
    let finalStop: StopReason;
    if (stopReason === "length" || stopReason === "content_filter") {
      finalStop = stopReason;
    } else if (toolCalls.length > 0) {
      finalStop = "tool_calls";
    } else {
      finalStop = stopReason;
    }
    const blocks: ReadonlyArray<ReasoningBlock> =
      reasoning.length > 0 ? [{ type: "thinking", text: reasoning }] : [];
    const event: WireEvent = {
      type: "done",
      stopReason: finalStop,
      text,
      reasoning: blocks,
      toolCalls,
      usage,
    };
    doneEmitted = true;
    return event;
  };

  const decodeImpl = (event: SseEventData): ReadonlyArray<WireEvent> => {
    if (doneEmitted) return [];
    if (event === "[DONE]") return [buildDone()];

    const out: Array<WireEvent> = [];
    const model = event.model;
    if (!modelSent && typeof model === "string" && model.length > 0) {
      modelSent = true;
      out.push({ type: "model", model });
    }

    if (event.usage !== undefined) {
      const parsed = parseUsage(event.usage);
      if (parsed !== undefined) usage = parsed;
    }

    const choices = Array.isArray(event.choices) ? event.choices : [];
    for (const choice of choices) {
      if (!isRecord(choice)) continue;
      if (typeof choice.index === "number" && choice.index !== 0) continue;
      const delta = isRecord(choice.delta) ? choice.delta : undefined;
      if (delta !== undefined) {
        for (const deltaText of [delta.content, delta.refusal]) {
          if (typeof deltaText === "string" && deltaText.length > 0) {
            text += deltaText;
            out.push({ type: "text", delta: deltaText });
          }
        }
        const reasoningDelta =
          typeof delta.reasoning_content === "string"
            ? delta.reasoning_content
            : typeof delta.reasoning === "string"
              ? delta.reasoning
              : undefined;
        if (reasoningDelta !== undefined && reasoningDelta.length > 0) {
          reasoning += reasoningDelta;
          out.push({ type: "reasoning", delta: reasoningDelta });
        }
        const deltas = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
        for (const toolDelta of deltas) {
          if (!isRecord(toolDelta)) continue;
          const index =
            typeof toolDelta.index === "number" && Number.isFinite(toolDelta.index)
              ? toolDelta.index
              : undefined;
          const providedId =
            typeof toolDelta.id === "string" && toolDelta.id.length > 0 ? toolDelta.id : undefined;
          const pending = resolveCall(index, providedId);
          const fn = isRecord(toolDelta.function) ? toolDelta.function : undefined;
          if (fn !== undefined) {
            if (typeof fn.name === "string" && fn.name.length > 0 && pending.name.length === 0) {
              pending.name = fn.name;
            }
            if (typeof fn.arguments === "string") pending.arguments += fn.arguments;
          }
        }
      }
      const finish = choice.finish_reason;
      if (typeof finish === "string" && finish.length > 0) {
        finishSeen = true;
        stopReason = mapStopReason(finish);
      }
    }
    return out;
  };

  const end = (): ReadonlyArray<WireEvent> => {
    if (doneEmitted || !finishSeen) return [];
    return [buildDone()];
  };
  return Object.assign(decodeImpl, { end });
};
