import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema } from "effect/ai";
import { normalizeKcodeMcpToolName } from "@kcode/shared/kcodeMcpToolName";
import { runToolBatch, type ToolBatchTools } from "./McpToolBatch.ts";

// Only names the runner admits with a true readOnlyHint are used as reads here;
// admission itself is runner-owned (see the nested/direct-only test).
const READ_NAMES = [
  "suite_wiki_search",
  "suite_memory_search",
  "kcode_thread_list",
  "suite_kanban_list",
  "project_recall",
  "project_memory_search",
  "project_memory_read",
  "project_artifact_search",
  "project_artifact_list",
  "project_artifact_read",
  "project_wiki_search",
  "project_wiki_read",
  "project_wiki_index",
];
const KNOWN_NAMES = [
  ...READ_NAMES,
  "delegate_task",
  "kcode_thread_launch",
  "tool_batch",
  "tool_call",
  "tool_search",
  "unreviewed_read",
  "maestro_only_read",
  "some_write_tool",
  "project_memory_write",
  "project_memory_forget",
  "project_artifact_write",
  "project_artifact_delete",
];
const batchTools = (overrides: Partial<ToolBatchTools> = {}): ToolBatchTools => ({
  normalize: (name) =>
    normalizeKcodeMcpToolName(name, (candidate) => KNOWN_NAMES.includes(candidate)),
  isKnown: (name) => KNOWN_NAMES.includes(name),
  isEnabled: (name) => name !== "maestro_only_read",
  isReadOnly: (name) => READ_NAMES.includes(name),
  ...overrides,
});

interface BatchItem {
  index: number;
  status: string;
  result?: unknown;
  error?: string;
  truncated?: boolean;
}

type Invoke = (
  name: string,
  args: Record<string, unknown>,
) => Effect.Effect<McpSchema.CallToolResult, McpSchema.InvalidParams | McpSchema.InternalError>;

const bytes = (text: string) => new TextEncoder().encode(text).length;
const textResult = (text: string) =>
  new McpSchema.CallToolResult({ isError: false, content: [{ type: "text", text }] });
const errorResult = (text: string) =>
  new McpSchema.CallToolResult({ isError: true, content: [{ type: "text", text }] });
const batchText = (result: McpSchema.CallToolResult): string => {
  expect(result.content).toHaveLength(1);
  const first = result.content[0]!;
  return first.type === "text" ? first.text : "";
};
const resultsOf = (result: McpSchema.CallToolResult): Array<BatchItem> =>
  (JSON.parse(batchText(result)) as { results: Array<BatchItem> }).results;
const statusesOf = (result: McpSchema.CallToolResult) =>
  resultsOf(result)
    .map((item) => item.status)
    .join(",");
const outerBytesOf = (result: McpSchema.CallToolResult) => bytes(JSON.stringify(result));
const itemBytesOf = (item: BatchItem) => bytes(JSON.stringify(item));
const sizedInvoke =
  (textFor: (name: string) => string): Invoke =>
  (name) =>
    Effect.succeed(textResult(textFor(name)));
const runBatch = (calls: unknown, invoke: Invoke, tools: ToolBatchTools = batchTools()) =>
  runToolBatch({ calls }, tools, invoke);
const expectItemErrors = (items: Array<BatchItem>) => {
  for (const item of items) {
    expect(typeof item.error).toBe("string");
    expect(item.error!.length).toBeGreaterThan(0);
  }
};

it.effect("returns ordered results in one text payload with arguments passed through", () =>
  Effect.gen(function* () {
    const seen: Array<[string, Record<string, unknown>]> = [];
    const invoke: Invoke = (name, args) =>
      Effect.sync(() => {
        seen.push([name, args]);
        return textResult(`result:${name}:${String(args.q ?? "")}`);
      });
    const result = yield* runBatch(
      [
        { name: "suite_wiki_search", arguments: { q: "alpha" } },
        { name: "suite_memory_search" },
        { name: "kcode_thread_list", arguments: {} },
      ],
      invoke,
    );
    expect(result).toBeInstanceOf(McpSchema.CallToolResult);
    expect(statusesOf(result)).toBe("ok,ok,ok");
    const items = resultsOf(result);
    expect(items.map((item) => item.index)).toEqual([0, 1, 2]);
    expect(JSON.stringify(items[0]!.result)).toContain("result:suite_wiki_search:alpha");
    expect(items[0]!.truncated).toBeUndefined();
    expect(seen).toEqual([
      ["suite_wiki_search", { q: "alpha" }],
      ["suite_memory_search", {}],
      ["kcode_thread_list", {}],
    ]);
  }),
);

it.effect("runs reads truly concurrently up to four at once", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const fourStarted = yield* Deferred.make<void>();
    const started = yield* Ref.make(0);
    const active = yield* Ref.make(0);
    const maxActive = yield* Ref.make(0);
    const invoke: Invoke = (name, args) =>
      Effect.gen(function* () {
        const nowActive = yield* Ref.updateAndGet(active, (n) => n + 1);
        yield* Ref.update(maxActive, (n) => Math.max(n, nowActive));
        const nowStarted = yield* Ref.updateAndGet(started, (n) => n + 1);
        if (nowStarted === 4) yield* Deferred.succeed(fourStarted, undefined);
        yield* Deferred.await(gate);
        yield* Ref.update(active, (n) => n - 1);
        return textResult(`${name}:${String(args.id)}`);
      });
    const calls = Array.from({ length: 8 }, (_, id) => ({
      name: "suite_wiki_search",
      arguments: { id },
    }));
    const fiber = yield* Effect.forkChild(runBatch(calls, invoke));
    yield* Deferred.await(fourStarted);
    expect(yield* Ref.get(started)).toBe(4);
    yield* Deferred.succeed(gate, undefined);
    const result = yield* Fiber.join(fiber);
    expect(yield* Ref.get(maxActive)).toBe(4);
    expect(statusesOf(result)).toBe("ok,ok,ok,ok,ok,ok,ok,ok");
    expect(resultsOf(result).map((item) => item.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(JSON.stringify(resultsOf(result)[7]!.result)).toContain(":7");
  }),
);

it.effect("serializes writes between read groups", () =>
  Effect.gen(function* () {
    const events: Array<string> = [];
    const readGate = yield* Deferred.make<void>();
    const readStarted = yield* Deferred.make<void>();
    const writeGate = yield* Deferred.make<void>();
    const writeStarted = yield* Deferred.make<void>();
    const invoke: Invoke = (name, args) =>
      Effect.gen(function* () {
        const label = `${name}:${String(args.label)}`;
        yield* Effect.sync(() => events.push(`start:${label}`));
        if (args.label === "r1") yield* Deferred.succeed(readStarted, undefined);
        if (args.label === "w1") yield* Deferred.succeed(writeStarted, undefined);
        if (args.label === "r1") yield* Deferred.await(readGate);
        if (args.label === "w1") yield* Deferred.await(writeGate);
        yield* Effect.sync(() => events.push(`end:${label}`));
        return textResult(label);
      });
    const fiber = yield* Effect.forkChild(
      runBatch(
        [
          { name: "suite_wiki_search", arguments: { label: "r1" } },
          {
            name: "delegate_task",
            arguments: { label: "w1", clientRequestId: "w1", mode: "async" },
          },
          { name: "kcode_thread_launch", arguments: { label: "w2", clientRequestId: "w2" } },
          { name: "suite_memory_search", arguments: { label: "r2" } },
        ],
        invoke,
      ),
    );
    yield* Deferred.await(readStarted);
    expect(events).toEqual(["start:suite_wiki_search:r1"]);
    yield* Deferred.succeed(readGate, undefined);
    yield* Deferred.await(writeStarted);
    expect(events).toContain("end:suite_wiki_search:r1");
    expect(events).not.toContain("start:kcode_thread_launch:w2");
    expect(events).not.toContain("start:suite_memory_search:r2");
    yield* Deferred.succeed(writeGate, undefined);
    const result = yield* Fiber.join(fiber);
    expect(statusesOf(result)).toBe("ok,ok,ok,ok");
    const endW1 = events.indexOf("end:delegate_task:w1");
    expect(events.indexOf("start:kcode_thread_launch:w2")).toBeGreaterThan(endW1);
    expect(events.indexOf("start:suite_memory_search:r2")).toBeGreaterThan(
      events.indexOf("end:kcode_thread_launch:w2"),
    );
  }),
);

it.effect("mixed success and independent failures", () =>
  Effect.gen(function* () {
    const invoke: Invoke = (name, args) => {
      switch (args.kind) {
        case "ok":
          return Effect.succeed(textResult("fine"));
        case "isError":
          return Effect.succeed(errorResult("tool said no"));
        case "invalid":
          return Effect.fail(new McpSchema.InvalidParams({ message: "bad args for target" }));
        case "internal":
          return Effect.fail(new McpSchema.InternalError({ message: "target exploded" }));
        case "die":
          return Effect.die(new Error("secret-token-123"));
        default:
          return Effect.interrupt;
      }
    };
    const result = yield* runBatch(
      ["ok", "isError", "invalid", "internal", "die", "interrupt"].map((kind) => ({
        name: "suite_wiki_search",
        arguments: { kind },
      })),
      invoke,
    );
    const items = resultsOf(result);
    expect(statusesOf(result)).toBe("ok,error,error,error,error,cancelled");
    expect(JSON.stringify(items[0]!.result)).toContain("fine");
    expect(items[1]!.error).toContain("tool said no");
    expect(items[2]!.error).toContain("bad args for target");
    expect(items[3]!.error).toContain("target exploded");
    expect(items[4]!.error).not.toContain("secret-token-123");
    expect(batchText(result)).not.toContain("secret-token-123");
    expect(items[4]!.error!.length).toBeGreaterThan(0);
  }),
);

it.effect("rejects malformed payloads with InvalidParams and dispatches nothing", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make(0);
    const invoke: Invoke = () =>
      Effect.tap(Effect.succeed(textResult("x")), () => Ref.update(dispatched, (n) => n + 1));
    const read = { name: "suite_wiki_search", arguments: {} };
    const payloads: Array<unknown> = [
      null,
      "calls",
      [],
      {},
      { calls: "nope" },
      { calls: [] },
      { calls: Array.from({ length: 9 }, () => read) },
      { calls: [read], timeoutMs: 0 },
      { calls: [read], timeoutMs: 45001 },
      { calls: [read], timeoutMs: 1.5 },
      { calls: [read], timeoutMs: "1000" },
    ];
    for (const payload of payloads) {
      const error = yield* Effect.flip(runToolBatch(payload, batchTools(), invoke));
      expect(error).toBeInstanceOf(McpSchema.InvalidParams);
    }
    expect(yield* Ref.get(dispatched)).toBe(0);
  }),
);

it.effect("malformed items are per-item errors, valid sibling runs", () =>
  Effect.gen(function* () {
    const dispatched: Array<string> = [];
    const invoke: Invoke = (name) =>
      Effect.sync(() => {
        dispatched.push(name);
        return textResult("ok");
      });
    const result = yield* runBatch(
      [
        { name: "suite_wiki_search", arguments: { q: "ok" } },
        null,
        { arguments: {} },
        { name: "   " },
        { name: 42 },
        { name: "suite_memory_search", arguments: [] },
        { name: "suite_memory_search", arguments: "x" },
        { name: "suite_memory_search", arguments: null },
      ],
      invoke,
    );
    expect(statusesOf(result)).toBe("ok,error,error,error,error,error,error,error");
    expect(resultsOf(result).map((item) => item.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(dispatched).toEqual(["suite_wiki_search"]);
    expectItemErrors(resultsOf(result).slice(1));
    expect(outerBytesOf(result)).toBeLessThanOrEqual(8000);
  }),
);

it.effect("refuses nested and direct-only targets per item", () =>
  Effect.gen(function* () {
    const dispatched: Array<string> = [];
    const invoke: Invoke = (name) =>
      Effect.sync(() => {
        dispatched.push(name);
        return textResult("ok");
      });
    // kcode_thread_list loses its readOnlyHint; unreviewed_read keeps one but is not runner-admitted.
    const tools = batchTools({
      isReadOnly: (name) =>
        name !== "kcode_thread_list" && (READ_NAMES.includes(name) || name === "unreviewed_read"),
    });
    const result = yield* runBatch(
      [
        { name: "suite_wiki_search", arguments: {} },
        { name: "kcode_thread_list", arguments: {} },
        { name: "unreviewed_read", arguments: {} },
        { name: "some_unknown_tool", arguments: {} },
        { name: "tool_batch", arguments: { calls: [] } },
        { name: "tool_call", arguments: { name: "suite_wiki_search" } },
        { name: "tool_search", arguments: { name: "suite_wiki_search" } },
        { name: "delegate_task", arguments: { clientRequestId: "sync-1", mode: "wait" } },
      ],
      invoke,
      tools,
    );
    expect(statusesOf(result)).toBe("ok,error,error,error,error,error,error,error");
    expect(dispatched).toEqual(["suite_wiki_search"]);
    expectItemErrors(resultsOf(result).slice(1));
  }),
);

it.effect("prefixed wrapper names normalize before the wrapper check", () =>
  Effect.gen(function* () {
    const dispatched: Array<string> = [];
    const invoke: Invoke = (name) =>
      Effect.sync(() => {
        dispatched.push(name);
        return textResult("ok");
      });
    const result = yield* runBatch(
      [
        { name: "mcp__kcode__tool_batch", arguments: {} },
        { name: "mcp__kcode__tool_call", arguments: {} },
        { name: "mcp__kcode__tool_search", arguments: {} },
        { name: "tool_batch", arguments: {} },
        { name: "tool_call", arguments: {} },
        { name: "tool_search", arguments: {} },
        { name: "kcode.tool_batch", arguments: {} },
        { name: "suite_wiki_search", arguments: {} },
      ],
      invoke,
    );
    const items = resultsOf(result);
    expect(statusesOf(result)).toBe("error,error,error,error,error,error,error,ok");
    expect(items[0]!.error).toBe(
      "'tool_batch' is a wrapper and cannot be nested inside tool_batch.",
    );
    expect(items[1]!.error).toBe(
      "'tool_call' is a wrapper and cannot be nested inside tool_batch.",
    );
    expect(items[2]!.error).toBe(
      "'tool_search' is a wrapper and cannot be nested inside tool_batch.",
    );
    expect(dispatched).toEqual(["suite_wiki_search"]);
  }),
);

it.effect(
  "prefixed reads dispatch bare; unknown, unavailable and ineligible name their reason",
  () =>
    Effect.gen(function* () {
      const dispatched: Array<string> = [];
      const invoke: Invoke = (name) =>
        Effect.sync(() => {
          dispatched.push(name);
          return textResult("ok");
        });
      const result = yield* runBatch(
        [
          { name: " suite_wiki_search ", arguments: {} },
          { name: "mcp__kcode__suite_wiki_search", arguments: {} },
          { name: " mcp__github__create_issue ", arguments: {} },
          { name: "maestro_only_read", arguments: {} },
          { name: "some_write_tool", arguments: {} },
          { name: "suite_kanban_list", arguments: {} },
        ],
        invoke,
      );
      const items = resultsOf(result);
      expect(statusesOf(result)).toBe("ok,ok,error,error,error,ok");
      expect(items[2]!.error).toBe(
        "Unknown KCode tool 'mcp__github__create_issue'. Use a bare KCode tool name such as suite_wiki_search; find names with tool_search.",
      );
      expect(items[3]!.error).toBe("'maestro_only_read' is not available to this caller.");
      expect(items[4]!.error).toBe("'some_write_tool' is not batch-eligible. Call it directly.");
      expect(dispatched).toEqual(["suite_wiki_search", "suite_wiki_search", "suite_kanban_list"]);
    }),
);

it.effect("launch keys: missing and duplicate rejected per item", () =>
  Effect.gen(function* () {
    const dispatched: Array<string> = [];
    const invoke: Invoke = (name, args) =>
      Effect.sync(() => {
        dispatched.push(`${name}:${String(args.clientRequestId)}`);
        return textResult("launched");
      });
    const result = yield* runBatch(
      [
        { name: "delegate_task", arguments: { mode: "async" } },
        { name: "delegate_task", arguments: { clientRequestId: "   " } },
        { name: "delegate_task", arguments: { clientRequestId: " dup ", mode: "async" } },
        { name: "delegate_task", arguments: { clientRequestId: "dup" } },
        { name: "kcode_thread_launch", arguments: { clientRequestId: "launch-1" } },
        { name: "kcode_thread_launch", arguments: {} },
        { name: "kcode_thread_launch", arguments: { clientRequestId: " launch-1 " } },
      ],
      invoke,
    );
    const items = resultsOf(result);
    expect(statusesOf(result)).toBe("error,error,ok,error,ok,error,error");
    expect(dispatched).toEqual(["delegate_task: dup ", "kcode_thread_launch:launch-1"]);
    expect(items[0]!.error).toContain("clientRequestId");
    expect(items[5]!.error).toContain("clientRequestId");
  }),
);

it.effect("deadline cancels in-flight work, skips unstarted and past-cap reads", () =>
  Effect.gen(function* () {
    const slowStarted = yield* Deferred.make<void>();
    const dispatched: Array<string> = [];
    const invoke: Invoke = (name, args) =>
      Effect.gen(function* () {
        yield* Effect.sync(() => dispatched.push(name));
        if (args.kind === "slow") {
          yield* Deferred.succeed(slowStarted, undefined);
          yield* Effect.sleep(Duration.seconds(60));
        }
        return textResult(String(args.kind));
      });
    const fiber = yield* Effect.forkChild(
      runToolBatch(
        {
          timeoutMs: 1000,
          calls: [
            { name: "suite_wiki_search", arguments: { kind: "fast" } },
            { name: "suite_memory_search", arguments: { kind: "slow" } },
            {
              name: "delegate_task",
              arguments: { kind: "write", clientRequestId: "after-timeout" },
            },
          ],
        },
        batchTools(),
        invoke,
      ),
    );
    yield* Deferred.await(slowStarted);
    yield* TestClock.adjust(Duration.millis(1000));
    const result = yield* Fiber.join(fiber);
    expect(statusesOf(result)).toBe("ok,cancelled,skipped");
    expect(dispatched).not.toContain("delegate_task");

    const fourStarted = yield* Deferred.make<void>();
    const started = yield* Ref.make(0);
    const slowReads: Invoke = () =>
      Effect.gen(function* () {
        const now = yield* Ref.updateAndGet(started, (n) => n + 1);
        if (now === 4) yield* Deferred.succeed(fourStarted, undefined);
        yield* Effect.sleep(Duration.seconds(60));
        return textResult("late");
      });
    const fiber2 = yield* Effect.forkChild(
      runToolBatch(
        {
          timeoutMs: 500,
          calls: Array.from({ length: 8 }, () => ({ name: "suite_wiki_search", arguments: {} })),
        },
        batchTools(),
        slowReads,
      ),
    );
    yield* Deferred.await(fourStarted);
    yield* TestClock.adjust(Duration.millis(500));
    const result2 = yield* Fiber.join(fiber2);
    expect(statusesOf(result2)).toBe(
      "cancelled,cancelled,cancelled,cancelled,skipped,skipped,skipped,skipped",
    );
    expect(yield* Ref.get(started)).toBe(4);
  }),
);

it.effect("interrupts in-flight children when the outer fiber is interrupted", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const interrupted = yield* Ref.make(false);
    const slowInvoke: Invoke = () =>
      Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined);
        return yield* Deferred.await(gate).pipe(
          Effect.as(textResult("never")),
          Effect.onInterrupt(() => Ref.set(interrupted, true)),
        );
      });
    const fiber = yield* Effect.forkChild(
      runBatch([{ name: "suite_wiki_search", arguments: {} }], slowInvoke),
    );
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);
    expect(yield* Ref.get(interrupted)).toBe(true);
    expect(Exit.isFailure(exit)).toBe(true);
  }),
);

it.effect("admits the nine project read tools and refuses the four project writes", () =>
  Effect.gen(function* () {
    const reads = [
      "project_recall",
      "project_memory_search",
      "project_memory_read",
      "project_artifact_search",
      "project_artifact_list",
      "project_artifact_read",
      "project_wiki_search",
      "project_wiki_read",
      "project_wiki_index",
    ];
    const writes = [
      "project_memory_write",
      "project_memory_forget",
      "project_artifact_write",
      "project_artifact_delete",
    ];
    const dispatched: Array<string> = [];
    const invoke: Invoke = (name) =>
      Effect.sync(() => {
        dispatched.push(name);
        return textResult("ok");
      });
    const firstReads = reads.slice(0, 8);
    const readResult = yield* runBatch(
      firstReads.map((name) => ({ name, arguments: {} })),
      invoke,
    );
    expect(statusesOf(readResult)).toBe("ok,ok,ok,ok,ok,ok,ok,ok");
    const lastReadResult = yield* runBatch(
      reads.slice(8).map((name) => ({ name, arguments: {} })),
      invoke,
    );
    expect(statusesOf(lastReadResult)).toBe("ok");
    expect(dispatched).toEqual(reads);
    const writeResult = yield* runBatch(
      writes.map((name) => ({ name, arguments: {} })),
      invoke,
    );
    const items = resultsOf(writeResult);
    expect(statusesOf(writeResult)).toBe("error,error,error,error");
    expect(dispatched).toEqual(reads);
    for (const [index, name] of writes.entries()) {
      expect(items[index]?.error).toBe(`'${name}' is not batch-eligible. Call it directly.`);
    }
  }),
);

it.effect("sizing: per-item 4000 B and outer 8000 B caps, shared fairly", () =>
  Effect.gen(function* () {
    const single = yield* runBatch(
      [{ name: "suite_wiki_search", arguments: {} }],
      sizedInvoke(() => '"\\'.repeat(3000)),
    );
    expect(outerBytesOf(single)).toBeLessThanOrEqual(8000);
    const [item] = resultsOf(single);
    expect(item!.status).toBe("ok");
    expect(item!.truncated).toBe(true);
    expect(itemBytesOf(item!)).toBeLessThanOrEqual(4000);

    const pair = yield* runBatch(
      [
        { name: "suite_wiki_search", arguments: {} },
        { name: "suite_memory_search", arguments: {} },
      ],
      sizedInvoke(() => "a".repeat(6000)),
    );
    expect(outerBytesOf(pair)).toBeLessThanOrEqual(8000);
    for (const pairItem of resultsOf(pair)) {
      expect(pairItem.status).toBe("ok");
      expect(pairItem.truncated).toBe(true);
      expect(itemBytesOf(pairItem)).toBeGreaterThan(1000);
      expect(itemBytesOf(pairItem)).toBeLessThanOrEqual(4000);
    }
  }),
);

it.effect("sizing: hostile UTF-8 stays intact; shortened errors marked within caps", () =>
  Effect.gen(function* () {
    const emojiResult = yield* runBatch(
      [{ name: "suite_wiki_search", arguments: {} }],
      sizedInvoke(() => "😀".repeat(4000)),
    );
    expect(outerBytesOf(emojiResult)).toBeLessThanOrEqual(8000);
    const [emojiItem] = resultsOf(emojiResult);
    expect(emojiItem!.truncated).toBe(true);
    expect(itemBytesOf(emojiItem!)).toBeLessThanOrEqual(4000);
    const text = batchText(emojiResult);
    expect(text).not.toContain("\uFFFD");
    expect(text).not.toMatch(/\\ud[89ab][0-9a-f]{2}(?!\\ud[cdef][0-9a-f]{2})/i);
    const emojiCount = text.split("😀").length - 1;
    expect(emojiCount).toBeGreaterThan(0);
    expect(emojiCount).toBeLessThan(4000);

    const invoke: Invoke = (name) =>
      Effect.succeed(
        name === "suite_wiki_search" ? errorResult("e".repeat(5000)) : textResult("ok"),
      );
    const errorResultBatch = yield* runBatch(
      [
        { name: "x".repeat(5000), arguments: {} },
        { name: "suite_wiki_search", arguments: {} },
      ],
      invoke,
    );
    expect(outerBytesOf(errorResultBatch)).toBeLessThanOrEqual(8000);
    expect(statusesOf(errorResultBatch)).toBe("error,error");
    for (const item of resultsOf(errorResultBatch)) {
      expect(item.truncated).toBe(true);
      expect(itemBytesOf(item)).toBeLessThanOrEqual(4000);
      expect(typeof item.error).toBe("string");
      expect(item.error!.length).toBeGreaterThan(0);
    }
  }),
);
