// oxlint-disable-next-line effecttsgo/node-builtin-import -- tool call ids need synchronous randomness in the decoder.
import * as NodeCrypto from "node:crypto";
import type {
  ModelRequest,
  ReasoningBlock,
  StopReason,
  TokenUsage,
  ToolCall,
  WireEvent,
} from "../types.ts";
import { assistantWireText, cutNotice, replayArguments } from "../cut.ts";
import { joinTextParts, resolveImageRefs } from "./http.ts";
import type { SseEventData, StreamDecoder } from "./http.ts";

const generateCallId = (): string => `call_${NodeCrypto.randomBytes(12).toString("hex")}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const ANTHROPIC_DEFAULT_MAX_TOKENS = 32_000;
const EFFORT_BUDGET_RESERVE_CAP = 16_000;
const EFFORT_BUDGET_MIN_TOKENS = 1024;
const EFFORT_BUDGETS: Readonly<Record<string, number>> = {
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 32_000,
  max: 32_000,
};

export const anthropicEffortBudget = (request: ModelRequest): number | undefined => {
  if (request.effort === undefined) return undefined;
  const base = EFFORT_BUDGETS[request.effort];
  if (base === undefined) return undefined;
  const maxTokens = request.maxOutputTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS;
  const reserve = Math.min(EFFORT_BUDGET_RESERVE_CAP, Math.floor(maxTokens / 2));
  const budget = Math.min(base, maxTokens - reserve);
  return budget >= EFFORT_BUDGET_MIN_TOKENS ? budget : undefined;
};

export interface BuildAnthropicOptions {
  readonly thinkingBudgetTokens?: number;
}

const anthropicImageBlock = (image: {
  readonly mimeType: string;
  readonly base64: string;
}): Record<string, unknown> => ({
  type: "image",
  source: { type: "base64", media_type: image.mimeType, data: image.base64 },
});

export const buildAnthropicRequest = (
  request: ModelRequest,
  options?: BuildAnthropicOptions,
): Record<string, unknown> => {
  const messages: Array<{
    role: "user" | "assistant";
    content: Array<Record<string, unknown>>;
  }> = [];
  const pushBlocks = (
    role: "user" | "assistant",
    blocks: ReadonlyArray<Record<string, unknown>>,
  ) => {
    if (blocks.length === 0) return;
    const previous = messages[messages.length - 1];
    if (previous !== undefined && previous.role === role) {
      previous.content.push(...blocks);
    } else {
      messages.push({ role, content: [...blocks] });
    }
  };

  for (let index = 0; index < request.entries.length; index += 1) {
    const entry = request.entries[index];
    if (entry === undefined) continue;
    if (entry.role === "user") {
      const resolved = resolveImageRefs(entry.images, request.images);
      const text = joinTextParts(entry.text, resolved.missingText);
      const blocks: Array<Record<string, unknown>> = [];
      if (resolved.images.length === 0) {
        blocks.push({ type: "text", text });
      } else {
        if (text.length > 0) blocks.push({ type: "text", text });
        for (const image of resolved.images) blocks.push(anthropicImageBlock(image));
      }
      pushBlocks("user", blocks);
      continue;
    }
    if (entry.role === "summary") {
      pushBlocks("user", [{ type: "text", text: entry.text }]);
      continue;
    }
    if (entry.role === "tool") {
      const resolved = resolveImageRefs(entry.images, request.images);
      const output = joinTextParts(entry.output, resolved.missingText);
      const content: unknown =
        resolved.images.length === 0
          ? output
          : [
              ...(output.length > 0 ? [{ type: "text", text: output }] : []),
              ...resolved.images.map(anthropicImageBlock),
            ];
      pushBlocks("user", [
        {
          type: "tool_result",
          tool_use_id: entry.toolCallId,
          content,
          ...(entry.isError ? { is_error: true } : {}),
        },
      ]);
      continue;
    }
    const blocks: Array<Record<string, unknown>> = [];
    if (
      index >= request.currentTurnStart &&
      entry.cut === undefined &&
      entry.reasoning !== undefined
    ) {
      for (const block of entry.reasoning) {
        if (block.type === "thinking") {
          blocks.push({
            type: "thinking",
            thinking: block.text,
            signature: block.signature ?? "",
          });
        } else if (block.type === "redacted") {
          blocks.push({ type: "redacted_thinking", data: block.data });
        }
      }
    }
    const text = assistantWireText(entry);
    if (text.length > 0 && !(entry.toolCalls.length > 0 && text.trim().length === 0)) {
      blocks.push({ type: "text", text });
    }
    for (const call of entry.toolCalls) {
      blocks.push({
        type: "tool_use",
        id: call.id,
        name: call.name,
        input: replayArguments(call.arguments),
      });
    }
    pushBlocks("assistant", blocks);
    if (entry.cut !== undefined) {
      pushBlocks("user", [{ type: "text", text: cutNotice(entry.cut) }]);
    }
  }

  const body: Record<string, unknown> = {
    model: request.model,
    max_tokens: request.maxOutputTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS,
    system: request.system,
    messages,
    stream: true,
  };
  if (request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters,
    }));
    if (request.toolChoice === "none") body.tool_choice = { type: "none" };
  }
  if (options?.thinkingBudgetTokens !== undefined) {
    body.thinking = { type: "enabled", budget_tokens: options.thinkingBudgetTokens };
  } else if (request.effort !== undefined && request.effort.length > 0) {
    if (request.effort === "none") {
      body.thinking = { type: "disabled" };
    } else {
      body.thinking = { type: "adaptive" };
      body.output_config = { effort: request.effort };
    }
  }
  return body;
};

const mapStopReason = (reason: string): StopReason =>
  reason === "end_turn" || reason === "stop_sequence"
    ? "stop"
    : reason === "tool_use"
      ? "tool_calls"
      : reason === "max_tokens" || reason === "model_context_window_exceeded"
        ? "length"
        : reason === "refusal"
          ? "content_filter"
          : "unknown";

interface ContentBlock {
  readonly index: number;
  type: string;
  text: string;
  thinking: string;
  signature: string;
  data: string;
  input: Record<string, unknown>;
  inputJson: string;
  id: string;
  name: string;
}

const newBlock = (index: number, type: string): ContentBlock => ({
  index,
  type,
  text: "",
  thinking: "",
  signature: "",
  data: "",
  input: {},
  inputJson: "",
  id: "",
  name: "",
});

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

export const createAnthropicDecoder = (): StreamDecoder => {
  let modelSent = false;
  let stopReason: StopReason = "unknown";
  let sawStopReason = false;
  let doneEmitted = false;
  let sawUsage = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  const blocks = new Map<number, ContentBlock>();

  const blockAt = (index: number, fallbackType: string): ContentBlock => {
    let block = blocks.get(index);
    if (block === undefined) {
      block = newBlock(index, fallbackType);
      blocks.set(index, block);
    }
    return block;
  };

  const applyUsage = (usage: unknown) => {
    if (!isRecord(usage)) return;
    const input = finiteNumber(usage.input_tokens);
    const output = finiteNumber(usage.output_tokens);
    const cacheRead = finiteNumber(usage.cache_read_input_tokens);
    const cacheCreation = finiteNumber(usage.cache_creation_input_tokens);
    if (input !== undefined) {
      inputTokens = input;
      sawUsage = true;
    }
    if (output !== undefined) {
      outputTokens = output;
      sawUsage = true;
    }
    if (cacheRead !== undefined) {
      cacheReadTokens = cacheRead;
      sawUsage = true;
    }
    if (cacheCreation !== undefined) {
      cacheCreationTokens = cacheCreation;
      sawUsage = true;
    }
  };

  const orderedBlocks = () => [...blocks.values()].sort((left, right) => left.index - right.index);

  const buildDone = (): WireEvent => {
    const ordered = orderedBlocks();
    const text = ordered
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
    const reasoning: Array<ReasoningBlock> = [];
    for (const block of ordered) {
      if (block.type === "thinking") {
        reasoning.push({
          type: "thinking",
          text: block.thinking,
          signature: block.signature,
        });
      } else if (block.type === "redacted_thinking") {
        reasoning.push({ type: "redacted", data: block.data });
      }
    }
    const toolCalls: Array<ToolCall> = [];
    for (const block of ordered) {
      if (block.type !== "tool_use") continue;
      const id = block.id.length > 0 ? block.id : generateCallId();
      const argumentsText =
        block.inputJson.length > 0
          ? block.inputJson
          : Object.keys(block.input).length > 0
            ? JSON.stringify(block.input)
            : "";
      toolCalls.push({ id, name: block.name, arguments: argumentsText });
    }
    let finalStop: StopReason;
    if (stopReason === "length" || stopReason === "content_filter") {
      finalStop = stopReason;
    } else if (toolCalls.length > 0) {
      finalStop = "tool_calls";
    } else {
      finalStop = stopReason;
    }
    const usage: TokenUsage | undefined = sawUsage
      ? {
          inputTokens: inputTokens + cacheReadTokens + cacheCreationTokens,
          outputTokens,
          cachedInputTokens: cacheReadTokens,
          reasoningTokens: 0,
        }
      : undefined;
    doneEmitted = true;
    return {
      type: "done",
      stopReason: finalStop,
      text,
      reasoning,
      toolCalls,
      usage,
    };
  };

  const decode = (event: SseEventData): ReadonlyArray<WireEvent> => {
    if (doneEmitted || typeof event === "string") return [];
    const out: Array<WireEvent> = [];
    const type = typeof event.type === "string" ? event.type : "";

    if (type === "message_start") {
      const message = isRecord(event.message) ? event.message : undefined;
      const model = message?.model;
      if (!modelSent && typeof model === "string" && model.length > 0) {
        modelSent = true;
        out.push({ type: "model", model });
      }
      applyUsage(message?.usage);
      return out;
    }

    if (type === "content_block_start") {
      const index = finiteNumber(event.index) ?? blocks.size;
      const content = isRecord(event.content_block) ? event.content_block : undefined;
      const blockType = typeof content?.type === "string" ? content.type : "text";
      const block = newBlock(index, blockType);
      blocks.set(index, block);
      if (blockType === "text") {
        block.text = typeof content?.text === "string" ? content.text : "";
        if (block.text.length > 0) out.push({ type: "text", delta: block.text });
      } else if (blockType === "thinking") {
        block.thinking = typeof content?.thinking === "string" ? content.thinking : "";
        block.signature = typeof content?.signature === "string" ? content.signature : "";
        if (block.thinking.length > 0) {
          out.push({ type: "reasoning", delta: block.thinking });
        }
      } else if (blockType === "redacted_thinking") {
        block.data = typeof content?.data === "string" ? content.data : "";
      } else if (blockType === "tool_use") {
        block.id = typeof content?.id === "string" ? content.id : "";
        block.name = typeof content?.name === "string" ? content.name : "";
        block.input = isRecord(content?.input) ? content.input : {};
      }
      return out;
    }

    if (type === "content_block_delta") {
      const index = finiteNumber(event.index) ?? 0;
      const delta = isRecord(event.delta) ? event.delta : undefined;
      const deltaType = typeof delta?.type === "string" ? delta.type : "";
      if (deltaType === "text_delta") {
        const text = typeof delta?.text === "string" ? delta.text : "";
        if (text.length > 0) {
          blockAt(index, "text").text += text;
          out.push({ type: "text", delta: text });
        }
      } else if (deltaType === "thinking_delta") {
        const thinking = typeof delta?.thinking === "string" ? delta.thinking : "";
        if (thinking.length > 0) {
          blockAt(index, "thinking").thinking += thinking;
          out.push({ type: "reasoning", delta: thinking });
        }
      } else if (deltaType === "signature_delta") {
        const signature = typeof delta?.signature === "string" ? delta.signature : "";
        if (signature.length > 0) blockAt(index, "thinking").signature += signature;
      } else if (deltaType === "input_json_delta") {
        const partial = typeof delta?.partial_json === "string" ? delta.partial_json : "";
        if (partial.length > 0) blockAt(index, "tool_use").inputJson += partial;
      }
      return out;
    }

    if (type === "message_delta") {
      const delta = isRecord(event.delta) ? event.delta : undefined;
      if (typeof delta?.stop_reason === "string" && delta.stop_reason.length > 0) {
        stopReason = mapStopReason(delta.stop_reason);
        sawStopReason = true;
      }
      applyUsage(event.usage);
      return out;
    }

    if (type === "message_stop") {
      return [buildDone()];
    }

    return out;
  };

  const end = (): ReadonlyArray<WireEvent> => {
    if (doneEmitted || !sawStopReason) return [];
    return [buildDone()];
  };
  return Object.assign(decode, { end });
};
