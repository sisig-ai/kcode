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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

export interface BuildResponsesOptions {
  readonly includeReasoning?: boolean;
}

export const buildResponsesRequest = (
  request: ModelRequest,
  options?: BuildResponsesOptions,
): Record<string, unknown> => {
  const includeReasoning = options?.includeReasoning ?? true;
  const input: Array<Record<string, unknown>> = [];
  const pendingToolImages: Array<ImageData> = [];
  const textPartsOf = (content: ReadonlyArray<Record<string, unknown>>, type: string): string =>
    content
      .filter((part) => part.type === type && typeof part.text === "string")
      .map((part) => String(part.text))
      .join("");
  const contentParts = (text: string, images: ReadonlyArray<ImageData>) => {
    const parts: Array<Record<string, unknown>> = [];
    if (text.length > 0) parts.push({ type: "input_text", text });
    for (const image of images) {
      parts.push({ type: "input_image", image_url: imageDataUri(image) });
    }
    return parts;
  };
  const userItem = (text: string, images: ReadonlyArray<ImageData>) => {
    const content = contentParts(text, images);
    if (content.length === 0) content.push({ type: "input_text", text: "" });
    return { type: "message", role: "user", content };
  };
  const pushUserItem = (text: string, images: ReadonlyArray<ImageData>) => {
    const previous = input[input.length - 1];
    if (
      previous !== undefined &&
      previous.type === "message" &&
      previous.role === "user" &&
      Array.isArray(previous.content)
    ) {
      const previousContent = previous.content as Array<Record<string, unknown>>;
      const previousHasImage = previousContent.some((part) => part.type === "input_image");
      const nextHasImage = images.length > 0;
      if (!previousHasImage && !nextHasImage) {
        previous.content = [
          {
            type: "input_text",
            text: joinBlankLine(textPartsOf(previousContent, "input_text"), text),
          },
        ];
      } else {
        previous.content = [...previousContent, ...contentParts(text, images)];
      }
      return;
    }
    input.push(userItem(text, images));
  };
  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return;
    pushUserItem("", pendingToolImages);
    pendingToolImages.length = 0;
  };
  const pushAssistantMessage = (text: string) => {
    if (text.length === 0) return;
    const previous = input[input.length - 1];
    if (previous !== undefined && previous.type === "message" && previous.role === "assistant") {
      const previousContent = Array.isArray(previous.content)
        ? (previous.content as Array<Record<string, unknown>>)
        : [];
      previous.content = [
        {
          type: "output_text",
          text: joinBlankLine(textPartsOf(previousContent, "output_text"), text),
        },
      ];
      return;
    }
    input.push({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text }],
    });
  };

  for (let index = 0; index < request.entries.length; index += 1) {
    const entry = request.entries[index];
    if (entry === undefined) continue;
    if (entry.role === "user") {
      flushToolImages();
      const resolved = resolveImageRefs(entry.images, request.images);
      pushUserItem(joinTextParts(entry.text, resolved.missingText), resolved.images);
      continue;
    }
    if (entry.role === "summary") {
      flushToolImages();
      pushUserItem(entry.text, []);
      continue;
    }
    if (entry.role === "tool") {
      const resolved = resolveImageRefs(entry.images, request.images);
      input.push({
        type: "function_call_output",
        call_id: entry.toolCallId,
        output: joinTextParts(entry.output, resolved.missingText),
      });
      for (const image of resolved.images) pendingToolImages.push(image);
      continue;
    }
    flushToolImages();
    if (
      includeReasoning &&
      index >= request.currentTurnStart &&
      entry.cut === undefined &&
      entry.reasoning !== undefined
    ) {
      for (const block of entry.reasoning) {
        if (block.type !== "encrypted") continue;
        input.push({
          type: "reasoning",
          id: block.id,
          encrypted_content: block.data,
          summary: block.text.length > 0 ? [{ type: "summary_text", text: block.text }] : [],
        });
      }
    }
    pushAssistantMessage(assistantWireText(entry));
    for (const call of entry.toolCalls) {
      input.push({
        type: "function_call",
        call_id: call.id,
        name: call.name,
        arguments: replayArgumentsText(call.arguments),
      });
    }
    if (entry.cut !== undefined) {
      pushUserItem(cutNotice(entry.cut), []);
    }
  }
  flushToolImages();

  const body: Record<string, unknown> = {
    model: request.model,
    instructions: request.system,
    input,
    stream: true,
    store: false,
  };
  if (includeReasoning) body.include = ["reasoning.encrypted_content"];
  if (request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
    if (request.toolChoice === "none") body.tool_choice = "none";
  }
  if (request.maxOutputTokens !== undefined) body.max_output_tokens = request.maxOutputTokens;
  if (request.effort !== undefined && request.effort.length > 0) {
    body.reasoning = { effort: request.effort, summary: "auto" };
  }
  return body;
};

const parseUsage = (value: unknown): TokenUsage | undefined => {
  if (!isRecord(value)) return undefined;
  const input = finiteNumber(value.input_tokens);
  const output = finiteNumber(value.output_tokens);
  if (input === undefined && output === undefined) return undefined;
  const inputDetails = isRecord(value.input_tokens_details)
    ? value.input_tokens_details
    : undefined;
  const outputDetails = isRecord(value.output_tokens_details)
    ? value.output_tokens_details
    : undefined;
  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    cachedInputTokens: finiteNumber(inputDetails?.cached_tokens) ?? 0,
    reasoningTokens: finiteNumber(outputDetails?.reasoning_tokens) ?? 0,
  };
};

const partsText = (value: unknown, types: ReadonlyArray<string>): string => {
  if (!Array.isArray(value)) return "";
  const parts: Array<string> = [];
  for (const part of value) {
    if (!isRecord(part)) continue;
    if (
      typeof part.type === "string" &&
      types.includes(part.type) &&
      typeof part.text === "string"
    ) {
      parts.push(part.text);
    }
  }
  return parts.join("");
};

const outputTextOf = (value: unknown): string => partsText(value, ["output_text", "text"]);

const reasoningTextOf = (content: unknown, summary: unknown): string => {
  const contentText = partsText(content, ["reasoning_text"]);
  return contentText.length > 0 ? contentText : partsText(summary, ["summary_text"]);
};

interface DecoderItem {
  readonly key: string;
  order: number;
  type: string;
  id: string;
  callId: string;
  name: string;
  argumentsDelta: string;
  argumentsInitial: string;
  argumentsDone: string | undefined;
  text: string;
  reasoningText: string;
  reasoningBlock: ReasoningBlock | undefined;
}

interface ItemRefs {
  readonly outputIndex: number | undefined;
  readonly itemId: string | undefined;
  readonly id: string | undefined;
}

const refsOf = (event: Record<string, unknown>, itemData?: Record<string, unknown>): ItemRefs => ({
  outputIndex:
    typeof event.output_index === "number" && Number.isInteger(event.output_index)
      ? event.output_index
      : undefined,
  itemId: nonEmptyString(event.item_id),
  id: nonEmptyString(itemData?.id),
});

const pickArguments = (item: DecoderItem): string => {
  let best = item.argumentsDelta;
  if (item.argumentsInitial.length > best.length) best = item.argumentsInitial;
  if (item.argumentsDone !== undefined && item.argumentsDone.length >= best.length) {
    best = item.argumentsDone;
  }
  return best;
};

export const createResponsesDecoder = (): StreamDecoder => {
  let modelSent = false;
  let text = "";
  let stopReason: StopReason = "unknown";
  let usage: TokenUsage | undefined;
  let doneEmitted = false;
  let nextOrder = 0;
  const items = new Map<string, DecoderItem>();
  const keyByItemId = new Map<string, string>();
  const keyByOutputIndex = new Map<number, string>();

  const newItem = (key: string, order: number | undefined): DecoderItem => {
    const resolvedOrder = order ?? nextOrder;
    if (order === undefined) nextOrder += 1;
    else nextOrder = Math.max(nextOrder, order + 1);
    const item: DecoderItem = {
      key,
      order: resolvedOrder,
      type: "",
      id: "",
      callId: "",
      name: "",
      argumentsDelta: "",
      argumentsInitial: "",
      argumentsDone: undefined,
      text: "",
      reasoningText: "",
      reasoningBlock: undefined,
    };
    items.set(key, item);
    return item;
  };

  const register = (refs: ItemRefs, key: string) => {
    if (refs.itemId !== undefined) keyByItemId.set(refs.itemId, key);
    if (refs.id !== undefined) keyByItemId.set(refs.id, key);
    if (refs.outputIndex !== undefined) keyByOutputIndex.set(refs.outputIndex, key);
    const item = items.get(key);
    if (item !== undefined && refs.outputIndex !== undefined) item.order = refs.outputIndex;
  };

  const findKey = (refs: ItemRefs): string | undefined => {
    if (refs.itemId !== undefined) {
      const key = keyByItemId.get(refs.itemId);
      if (key !== undefined) return key;
    }
    if (refs.id !== undefined) {
      const key = keyByItemId.get(refs.id);
      if (key !== undefined) return key;
    }
    if (refs.outputIndex !== undefined) return keyByOutputIndex.get(refs.outputIndex);
    return undefined;
  };

  const resolveItem = (refs: ItemRefs, itemData?: Record<string, unknown>): DecoderItem => {
    const existingKey = findKey(refs);
    if (existingKey !== undefined) {
      register(refs, existingKey);
      return items.get(existingKey)!;
    }
    const id = refs.id ?? refs.itemId;
    const key =
      id !== undefined
        ? `id:${id}`
        : refs.outputIndex !== undefined
          ? `index:${refs.outputIndex}`
          : `item:${nextOrder}`;
    const item = newItem(key, refs.outputIndex);
    register(refs, key);
    if (itemData !== undefined) {
      const callId = nonEmptyString(itemData.call_id);
      if (callId !== undefined) keyByItemId.set(callId, key);
    }
    return item;
  };

  const applyItemData = (item: DecoderItem, itemData: Record<string, unknown>) => {
    const type = nonEmptyString(itemData.type);
    if (type !== undefined) item.type = type;
    const id = nonEmptyString(itemData.id);
    if (id !== undefined) {
      item.id = id;
      keyByItemId.set(id, item.key);
    }
    const callId = nonEmptyString(itemData.call_id);
    if (callId !== undefined) {
      item.callId = callId;
      keyByItemId.set(callId, item.key);
    }
    const name = nonEmptyString(itemData.name);
    if (name !== undefined) item.name = name;
    const args = nonEmptyString(itemData.arguments);
    if (args !== undefined) item.argumentsInitial = args;
  };

  const itemFromEvent = (event: Record<string, unknown>, expectedType: string): DecoderItem => {
    const refs = refsOf(event);
    const existingKey = findKey(refs);
    if (existingKey !== undefined) return items.get(existingKey)!;
    let fallback: DecoderItem | undefined;
    for (const candidate of items.values()) {
      if (candidate.type === expectedType) fallback = candidate;
    }
    if (fallback !== undefined) {
      register(refs, fallback.key);
      return fallback;
    }
    const item = resolveItem(refs);
    item.type = expectedType;
    return item;
  };

  const appendDelta = (
    item: DecoderItem,
    delta: string,
    out: Array<WireEvent>,
    kind: "text" | "reasoning",
  ) => {
    if (delta.length === 0) return;
    if (kind === "text") {
      item.text += delta;
      text += delta;
      out.push({ type: "text", delta });
    } else {
      item.reasoningText += delta;
      out.push({ type: "reasoning", delta });
    }
  };

  const appendDone = (
    item: DecoderItem,
    field: "text" | "reasoningText",
    kind: "text" | "reasoning",
    full: string,
    out: Array<WireEvent>,
  ) => {
    if (full.length <= item[field].length || !full.startsWith(item[field])) return;
    const suffix = full.slice(item[field].length);
    item[field] = full;
    if (field === "text") text += suffix;
    out.push({ type: kind, delta: suffix });
  };

  const finalizeReasoning = (item: DecoderItem, itemData: Record<string, unknown>) => {
    const readable = reasoningTextOf(itemData.content, itemData.summary);
    const readableText = readable.length > 0 ? readable : item.reasoningText;
    const encrypted =
      typeof itemData.encrypted_content === "string" ? itemData.encrypted_content : "";
    item.reasoningText = readableText;
    item.reasoningBlock =
      encrypted.length > 0
        ? { type: "encrypted", id: item.id, data: encrypted, text: readableText }
        : { type: "thinking", text: readableText };
  };

  const absorbOutput = (output: unknown, out: Array<WireEvent>) => {
    if (!Array.isArray(output)) return;
    output.forEach((raw, index) => {
      if (!isRecord(raw)) return;
      const id = nonEmptyString(raw.id);
      const refs: ItemRefs = { outputIndex: index, itemId: id, id };
      const item = resolveItem(refs, raw);
      applyItemData(item, raw);
      const itemType = typeof raw.type === "string" ? raw.type : item.type;
      if (itemType === "reasoning" && item.reasoningBlock === undefined) {
        finalizeReasoning(item, raw);
      } else if (itemType === "message") {
        appendDone(item, "text", "text", outputTextOf(raw.content), out);
      } else if (itemType === "function_call") {
        if (typeof raw.arguments === "string" && raw.arguments.length > 0) {
          item.argumentsDone = raw.arguments;
        }
      }
    });
  };

  const buildDone = (): WireEvent => {
    doneEmitted = true;
    const ordered = [...items.values()].sort((left, right) => left.order - right.order);
    const reasoning: Array<ReasoningBlock> = [];
    const toolCalls: Array<ToolCall> = [];
    for (const item of ordered) {
      if (item.type === "reasoning") {
        if (item.reasoningBlock !== undefined) reasoning.push(item.reasoningBlock);
        else if (item.reasoningText.length > 0) {
          reasoning.push({ type: "thinking", text: item.reasoningText });
        }
      } else if (item.type === "function_call") {
        toolCalls.push({
          id: item.callId.length > 0 ? item.callId : item.id,
          name: item.name,
          arguments: pickArguments(item),
        });
      }
    }
    let finalStop: StopReason = stopReason;
    if (finalStop !== "length" && finalStop !== "content_filter") {
      finalStop = toolCalls.length > 0 ? "tool_calls" : stopReason;
    }
    return { type: "done", stopReason: finalStop, text, reasoning, toolCalls, usage };
  };

  const decode = (event: SseEventData): ReadonlyArray<WireEvent> => {
    if (doneEmitted || typeof event === "string") return [];
    const out: Array<WireEvent> = [];
    const responseData = isRecord(event.response) ? event.response : undefined;
    const model = nonEmptyString(event.model) ?? nonEmptyString(responseData?.model);
    if (!modelSent && model !== undefined) {
      modelSent = true;
      out.push({ type: "model", model });
    }
    const type = typeof event.type === "string" ? event.type : "";

    if (type === "response.output_item.added") {
      const itemData = isRecord(event.item) ? event.item : undefined;
      if (itemData === undefined) return out;
      const item = resolveItem(refsOf(event, itemData), itemData);
      applyItemData(item, itemData);
      return out;
    }

    if (type === "response.output_item.done") {
      const itemData = isRecord(event.item) ? event.item : undefined;
      if (itemData === undefined) return out;
      const item = resolveItem(refsOf(event, itemData), itemData);
      applyItemData(item, itemData);
      const itemType = typeof itemData.type === "string" ? itemData.type : item.type;
      if (itemType === "reasoning") {
        finalizeReasoning(item, itemData);
      } else if (itemType === "message") {
        appendDone(item, "text", "text", outputTextOf(itemData.content), out);
      } else if (itemType === "function_call") {
        if (typeof itemData.arguments === "string" && itemData.arguments.length > 0) {
          item.argumentsDone = itemData.arguments;
        }
      }
      return out;
    }

    if (type === "response.output_text.delta" || type === "response.refusal.delta") {
      const item = itemFromEvent(event, "message");
      const delta = typeof event.delta === "string" ? event.delta : "";
      appendDelta(item, delta, out, "text");
      return out;
    }

    if (type === "response.output_text.done") {
      if (typeof event.text === "string") {
        appendDone(itemFromEvent(event, "message"), "text", "text", event.text, out);
      }
      return out;
    }

    if (
      type === "response.reasoning_text.delta" ||
      type === "response.reasoning_summary_text.delta"
    ) {
      const item = itemFromEvent(event, "reasoning");
      const delta = typeof event.delta === "string" ? event.delta : "";
      appendDelta(item, delta, out, "reasoning");
      return out;
    }

    if (
      type === "response.reasoning_text.done" ||
      type === "response.reasoning_summary_text.done"
    ) {
      if (typeof event.text === "string") {
        appendDone(
          itemFromEvent(event, "reasoning"),
          "reasoningText",
          "reasoning",
          event.text,
          out,
        );
      }
      return out;
    }

    if (type === "response.function_call_arguments.delta") {
      const item = itemFromEvent(event, "function_call");
      if (typeof event.delta === "string") item.argumentsDelta += event.delta;
      return out;
    }

    if (type === "response.function_call_arguments.done") {
      const item = itemFromEvent(event, "function_call");
      if (typeof event.arguments === "string") item.argumentsDone = event.arguments;
      if (item.name.length === 0 && typeof event.name === "string") item.name = event.name;
      return out;
    }

    if (type === "response.completed") {
      const parsedUsage = parseUsage(responseData?.usage) ?? parseUsage(event.usage);
      if (parsedUsage !== undefined) usage = parsedUsage;
      if (responseData !== undefined) absorbOutput(responseData.output, out);
      stopReason = "stop";
      out.push(buildDone());
      return out;
    }

    if (type === "response.incomplete") {
      const parsedUsage = parseUsage(responseData?.usage) ?? parseUsage(event.usage);
      if (parsedUsage !== undefined) usage = parsedUsage;
      const details =
        responseData !== undefined && isRecord(responseData.incomplete_details)
          ? responseData.incomplete_details
          : undefined;
      const reason = typeof details?.reason === "string" ? details.reason : "";
      stopReason =
        reason === "max_output_tokens"
          ? "length"
          : reason === "content_filter"
            ? "content_filter"
            : "unknown";
      if (responseData !== undefined) absorbOutput(responseData.output, out);
      out.push(buildDone());
      return out;
    }

    return out;
  };

  const end = (): ReadonlyArray<WireEvent> => [];
  return Object.assign(decode, { end });
};
