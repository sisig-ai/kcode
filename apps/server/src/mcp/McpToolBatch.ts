import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { McpSchema } from "effect/ai";

const MAX_CALLS = 8;
const MAX_READ_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 45_000;
const WIRE_BUDGET_BYTES = 8_000;
const MAX_ITEM_ALLOWANCE_BYTES = 4_000;

const READ_TOOLS: ReadonlySet<string> = new Set([
  "suite_wiki_search",
  "suite_memory_search",
  "suite_artifact_search",
  "suite_kanban_search",
  "kcode_thread_search",
  "maestro_search",
  "suite_recall",
  "project_recall",
  "project_memory_search",
  "project_memory_read",
  "project_artifact_search",
  "project_artifact_list",
  "project_artifact_read",
  "project_wiki_search",
  "project_wiki_read",
  "project_wiki_index",
  "suite_wiki_read",
  "suite_artifact_read",
  "suite_kanban_read",
  "kcode_project_list",
  "kcode_thread_list",
  "orchestrator_capabilities",
  "kcode_environment_links",
  "maestro_recall",
  "suite_wiki_index",
  "suite_kanban_list",
  "suite_memory_read",
  "suite_artifact_list",
  "suite_commitment_list",
  "suite_thread_list",
]);

const DELEGATE_TASK = "delegate_task";
const THREAD_LAUNCH = "kcode_thread_launch";

const WRAPPER_TOOLS: ReadonlySet<string> = new Set(["tool_batch", "tool_call", "tool_search"]);

type ItemStatus = "ok" | "error" | "cancelled" | "skipped";

interface ItemResult {
  index: number;
  status: ItemStatus;
  result?: unknown;
  error?: string;
  truncated?: true;
}

interface BatchItem {
  readonly index: number;
  readonly name: string;
  readonly rawName: string;
  readonly args: Record<string, unknown>;
}

export interface ToolBatchTools {
  readonly normalize: (name: string) => string;
  readonly isKnown: (name: string) => boolean;
  readonly isEnabled: (name: string) => boolean;
  readonly isReadOnly: (name: string) => boolean;
}

type Segment = { readonly kind: "read"; readonly items: Array<BatchItem> } | BatchItem;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalidParams = (message: string) => Effect.fail(new McpSchema.InvalidParams({ message }));

const utf8Bytes = (value: string): number => Buffer.byteLength(value, "utf8");

const makeResult = (entries: ReadonlyArray<ItemResult>): McpSchema.CallToolResult =>
  new McpSchema.CallToolResult({
    content: [{ type: "text", text: JSON.stringify({ results: entries }) }],
  });

/** Bytes of `text` as JSON-encoded inside the outer CallToolResult, quotes excluded. */
const encodedBytes = (text: string): number => utf8Bytes(JSON.stringify(text)) - 2;

const entryEncodedBytes = (entry: ItemResult): number => encodedBytes(JSON.stringify(entry));

/** First `max` code points of `value`; `complete` when the whole value fits. */
const boundedCodePoints = (
  value: string,
  max: number,
): { readonly points: Array<string>; readonly complete: boolean } => {
  const points: Array<string> = [];
  for (const point of value) {
    if (points.length === max) return { points, complete: false };
    points.push(point);
  }
  return { points, complete: true };
};

const truncatedEntry = (entry: ItemResult, payload: string): ItemResult =>
  entry.status === "ok"
    ? { index: entry.index, status: entry.status, result: payload, truncated: true }
    : { index: entry.index, status: entry.status, error: payload, truncated: true };

const fitEntry = (entry: ItemResult, allowance: number): ItemResult => {
  const payload = entry.status === "ok" ? entry.result : entry.error;
  // One bounded preview: strings cap at `allowance` code points (each costs at
  // least 1 encoded byte), other payloads cap their serialized form the same way.
  const source = typeof payload === "string" ? payload : (JSON.stringify(payload) ?? "null");
  const bounded = boundedCodePoints(source, allowance);
  if (bounded.complete && entryEncodedBytes(entry) <= allowance) return entry;
  const fits = (count: number): boolean =>
    entryEncodedBytes(truncatedEntry(entry, bounded.points.slice(0, count).join(""))) <= allowance;
  let low = 0;
  let high = bounded.points.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return truncatedEntry(entry, bounded.points.slice(0, low).join(""));
};

/** Fixed per-item share of the wire budget, measured as entries appear escaped. */
const applyWireBudget = (entries: Array<ItemResult>): Array<ItemResult> => {
  const wrapperBytes = utf8Bytes(JSON.stringify(makeResult([])));
  const allowance = Math.min(
    MAX_ITEM_ALLOWANCE_BYTES,
    Math.floor(
      (WIRE_BUDGET_BYTES - wrapperBytes - Math.max(0, entries.length - 1)) / entries.length,
    ),
  );
  return entries.map((entry) => fitEntry(entry, allowance));
};

const usefulResult = (result: McpSchema.CallToolResult): unknown => {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const content = result.content ?? [];
  if (content.length === 0) return null;
  if (content.length === 1) {
    const [block] = content;
    return block?.type === "text" ? block.text : block;
  }
  return content.map((block) => {
    if (block.type === "text") return block.text;
    if (block.type === "image") return { type: "image", mimeType: block.mimeType };
    return block;
  });
};

const errorText = (result: McpSchema.CallToolResult): string => {
  const structured = result.structuredContent;
  if (isRecord(structured)) {
    if (typeof structured["message"] === "string") return structured["message"];
    const nested = structured["error"];
    if (isRecord(nested) && typeof nested["message"] === "string") return nested["message"];
  }
  const texts = (result.content ?? [])
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .filter((text) => text.trim().length > 0);
  if (texts.length > 0) return texts.join("\n");
  const serialized = structured === undefined ? undefined : JSON.stringify(structured);
  return serialized === undefined ? "tool failed" : serialized;
};

const failureMessage = (
  cause: Cause.Cause<unknown>,
): { status: "error" | "cancelled"; error: string } => {
  if (Cause.hasInterrupts(cause)) return { status: "cancelled", error: "cancelled" };
  if (cause.reasons.some(Cause.isDieReason)) return { status: "error", error: "internal error" };
  const failure = cause.reasons.find(Cause.isFailReason);
  const error = failure?.error;
  if (typeof error === "string" && error.length > 0) return { status: "error", error };
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string" &&
    error.message.length > 0
  ) {
    return { status: "error", error: error.message };
  }
  return { status: "error", error: "internal error" };
};

const parseEnvelope = Effect.fn("McpToolBatch.parseEnvelope")(function* (payload: unknown) {
  if (!isRecord(payload)) {
    return yield* invalidParams("tool_batch requires an object payload.");
  }
  const rawCalls = payload["calls"];
  if (!Array.isArray(rawCalls) || rawCalls.length < 1 || rawCalls.length > MAX_CALLS) {
    return yield* invalidParams(`calls must contain 1 to ${MAX_CALLS} items.`);
  }
  const rawTimeout = payload["timeoutMs"];
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (rawTimeout !== undefined) {
    if (
      typeof rawTimeout !== "number" ||
      !Number.isInteger(rawTimeout) ||
      rawTimeout < 1 ||
      rawTimeout > MAX_TIMEOUT_MS
    ) {
      return yield* invalidParams(`timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}.`);
    }
    timeoutMs = rawTimeout;
  }
  return { rawCalls, timeoutMs };
});

export const runToolBatch = Effect.fn("McpToolBatch.runToolBatch")(function* (
  payload: unknown,
  tools: ToolBatchTools,
  invoke: (
    name: string,
    args: Record<string, unknown>,
  ) => Effect.Effect<McpSchema.CallToolResult, McpSchema.InvalidParams | McpSchema.InternalError>,
): Effect.fn.Return<McpSchema.CallToolResult, McpSchema.InvalidParams> {
  const { rawCalls, timeoutMs } = yield* parseEnvelope(payload);
  const results: Array<ItemResult | undefined> = new Array<ItemResult | undefined>(rawCalls.length);
  const itemError = (index: number, error: string) => {
    results[index] = { index, status: "error", error };
  };

  const items: Array<BatchItem> = [];
  for (const [index, raw] of rawCalls.entries()) {
    if (!isRecord(raw)) {
      itemError(index, `calls[${index}] must be an object.`);
      continue;
    }
    const rawName = raw["name"];
    if (typeof rawName !== "string" || rawName.trim().length === 0) {
      itemError(index, `calls[${index}].name is required.`);
      continue;
    }
    const rawArgs = raw["arguments"];
    if (rawArgs !== undefined && !isRecord(rawArgs)) {
      itemError(index, `calls[${index}].arguments must be a JSON object.`);
      continue;
    }
    const trimmed = rawName.trim();
    items.push({ index, name: tools.normalize(trimmed), rawName: trimmed, args: rawArgs ?? {} });
  }

  const segments: Array<Segment> = [];
  const seenLaunchKeys = new Set<string>();

  for (const item of items) {
    const fail = (error: string) => itemError(item.index, error);
    if (WRAPPER_TOOLS.has(item.name)) {
      fail(`'${item.name}' is a wrapper and cannot be nested inside tool_batch.`);
      continue;
    }
    if (!tools.isKnown(item.name)) {
      fail(
        `Unknown KCode tool '${item.rawName}'. Use a bare KCode tool name such as suite_wiki_search; find names with tool_search.`,
      );
      continue;
    }
    if (!tools.isEnabled(item.name)) {
      fail(`'${item.name}' is not available to this caller.`);
      continue;
    }
    if (READ_TOOLS.has(item.name) && tools.isReadOnly(item.name) === true) {
      const last = segments[segments.length - 1];
      if (last !== undefined && "kind" in last) last.items.push(item);
      else segments.push({ kind: "read", items: [item] });
      continue;
    }
    if (item.name === DELEGATE_TASK || item.name === THREAD_LAUNCH) {
      if (item.name === DELEGATE_TASK) {
        const mode = item.args["mode"];
        if (mode !== undefined && mode !== "async") {
          fail("delegate_task must omit mode or use async mode in tool_batch. Call it directly.");
          continue;
        }
      }
      const key = item.args["clientRequestId"];
      if (typeof key !== "string" || key.trim().length === 0) {
        fail(`${item.name} requires a nonblank clientRequestId in tool_batch.`);
        continue;
      }
      const trimmedKey = key.trim();
      if (seenLaunchKeys.has(trimmedKey)) {
        fail(`duplicate clientRequestId '${trimmedKey}' in tool_batch.`);
        continue;
      }
      seenLaunchKeys.add(trimmedKey);
      segments.push(item);
      continue;
    }
    fail(`'${item.name}' is not batch-eligible. Call it directly.`);
  }

  const startedAt = yield* Clock.currentTimeMillis;

  const executeItem = Effect.fn("McpToolBatch.executeItem")(function* (item: BatchItem) {
    const remaining = timeoutMs - ((yield* Clock.currentTimeMillis) - startedAt);
    if (remaining <= 0) {
      results[item.index] = {
        index: item.index,
        status: "skipped",
        error: "skipped: deadline exceeded",
      };
      return;
    }
    const exit = yield* Effect.suspend(() => invoke(item.name, item.args)).pipe(
      Effect.timeoutOption(Duration.millis(remaining)),
      Effect.exit,
    );
    if (exit._tag === "Success") {
      if (Option.isNone(exit.value)) {
        results[item.index] = {
          index: item.index,
          status: "cancelled",
          error: "deadline exceeded",
        };
        return;
      }
      const result = Option.getOrThrow(exit.value);
      results[item.index] =
        result.isError === true
          ? { index: item.index, status: "error", error: errorText(result) }
          : { index: item.index, status: "ok", result: usefulResult(result) };
      return;
    }
    const failure = failureMessage(exit.cause);
    results[item.index] = { index: item.index, status: failure.status, error: failure.error };
  });

  for (const segment of segments) {
    if ("kind" in segment) {
      yield* Effect.forEach(segment.items, executeItem, {
        concurrency: MAX_READ_CONCURRENCY,
        discard: true,
      });
    } else {
      yield* executeItem(segment);
    }
  }

  const entries = applyWireBudget(
    rawCalls.map(
      (_, index) =>
        results[index] ?? {
          index,
          status: "skipped" as const,
          error: "skipped: deadline exceeded",
        },
    ),
  );
  return makeResult(entries);
});
