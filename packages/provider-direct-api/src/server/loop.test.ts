import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

import {
  blockedResponse,
  doneEvent,
  errorResponse,
  fakeError,
  makeFakeDirectApi,
  reply,
  textTurn,
  toolCall,
  usage,
  type FakeResponse,
  type FakeScript,
} from "./fakeDirectApi.testkit.ts";
import { SUMMARY_HEADING, SUMMARY_SYSTEM_PROMPT } from "./compaction.ts";
import { INTERRUPTED_TOOL_OUTPUT } from "./history.ts";
import {
  makeTurnSteering,
  runCompaction,
  runTurn,
  type LoopApprovalResult,
  type LoopEvent,
  type LoopToolInfo,
  type TurnOutcome,
} from "./loop.ts";
import type {
  ImageData,
  ImageRef,
  PreparedToolCall,
  ToolCall,
  ToolContext,
  ToolDecision,
  ToolPolicyInput,
  ToolResult,
  ToolRuntime,
  TranscriptEntry,
} from "./types.ts";

const policy: ToolPolicyInput = {
  runtimeMode: "approval-required",
  interactionMode: "default",
};

const makeTool = (input: {
  readonly name: string;
  readonly decision?: ToolDecision;
  readonly parallelSafe?: boolean;
  readonly sessionGrantKey?: string;
  readonly display?: PreparedToolCall["display"];
  readonly run?: (
    call: ToolCall,
    onOutput: (chunk: string) => Effect.Effect<void>,
  ) => Effect.Effect<ToolResult>;
}): ToolRuntime => ({
  definitions: () => [
    { name: input.name, description: input.name, parameters: { type: "object" } },
  ],
  prepare: (call) =>
    Effect.succeed({
      call,
      display: input.display ?? { kind: "read", subject: call.name },
      decision: input.decision ?? { type: "run" },
      parallelSafe: input.parallelSafe ?? false,
      sessionGrantKey: input.sessionGrantKey ?? call.name,
      run: (onOutput) =>
        (input.run ?? (() => Effect.succeed({ isError: false, output: `ran ${call.name}` })))(
          call,
          onOutput,
        ),
    }),
});

const baseContext = (redact: (text: string) => string): ToolContext => ({
  cwd: "/tmp",
  extraRoots: [],
  readablePaths: new Set(),
  environment: {},
  redact,
});

interface RunLoopOptions {
  readonly scripts: ReadonlyArray<FakeScript>;
  readonly tools?: ToolRuntime;
  readonly maxSteps?: number;
  readonly entries?: ReadonlyArray<TranscriptEntry>;
  readonly userText?: string;
  readonly sessionGrants?: Set<string>;
  readonly redact?: (text: string) => string;
  readonly userImages?: ReadonlyArray<ImageRef>;
  readonly effort?: string;
  readonly steering?: ReturnType<typeof makeTurnSteering>;
  readonly interrupt?: Deferred.Deferred<void>;
  readonly resolveImages?: (
    entries: ReadonlyArray<TranscriptEntry>,
  ) => Effect.Effect<ReadonlyMap<string, ImageData>>;
  readonly contextWindow?: (servedModel: string | undefined) => number;
  readonly approvalReply?: (request: {
    readonly tool: LoopToolInfo;
    readonly prompt: string;
  }) => Effect.Effect<LoopApprovalResult>;
}

const noImages = () => Effect.succeed(new Map<string, ImageData>());

const runLoop = (options: RunLoopOptions) =>
  Effect.gen(function* () {
    const fake = yield* makeFakeDirectApi({ scripts: options.scripts });
    const interrupt = options.interrupt ?? (yield* Deferred.make<void>());
    const steering = options.steering ?? makeTurnSteering();
    const events: Array<LoopEvent> = [];
    const persisted: Array<TranscriptEntry> = [];
    const approvals: Array<{ readonly tool: LoopToolInfo; readonly prompt: string }> = [];
    const tools = options.tools ?? makeTool({ name: "echo" });
    const redact = options.redact ?? ((text: string) => text);
    const outcome = yield* runTurn({
      model: "requested-model",
      system: "system",
      entries: options.entries ?? [],
      userText: options.userText ?? "hello",
      ...(options.userImages === undefined ? {} : { userImages: options.userImages }),
      ...(options.effort === undefined ? {} : { effort: options.effort }),
      policy,
      toolContext: baseContext(redact),
      toolRuntime: tools,
      client: fake.client,
      redact,
      maxSteps: options.maxSteps ?? 100,
      maxOutputTokens: undefined,
      sessionGrants: options.sessionGrants ?? new Set(),
      steering,
      interrupt,
      resolveImages: options.resolveImages ?? noImages,
      contextWindow: options.contextWindow ?? (() => 128_000),
      persist: (entries) =>
        Effect.sync(() => {
          persisted.push(...entries);
        }),
      onEvent: (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      requestApproval: (request) =>
        Effect.gen(function* () {
          approvals.push(request);
          return options.approvalReply === undefined
            ? { decision: "accept" as const }
            : yield* options.approvalReply(request);
        }),
    });
    return { outcome, fake, events, persisted, approvals, steering };
  });

const runCompact = (options: RunLoopOptions) =>
  Effect.gen(function* () {
    const fake = yield* makeFakeDirectApi({ scripts: options.scripts });
    const interrupt = options.interrupt ?? (yield* Deferred.make<void>());
    const steering = options.steering ?? makeTurnSteering();
    const events: Array<LoopEvent> = [];
    const persisted: Array<TranscriptEntry> = [];
    const tools = options.tools ?? makeTool({ name: "echo" });
    const redact = options.redact ?? ((text: string) => text);
    const outcome = yield* runCompaction({
      model: "requested-model",
      system: "system",
      entries: options.entries ?? [],
      policy,
      toolContext: baseContext(redact),
      toolRuntime: tools,
      client: fake.client,
      redact,
      maxSteps: options.maxSteps ?? 100,
      maxOutputTokens: undefined,
      sessionGrants: options.sessionGrants ?? new Set(),
      steering,
      interrupt,
      resolveImages: options.resolveImages ?? noImages,
      contextWindow: options.contextWindow ?? (() => 128_000),
      persist: (entries) =>
        Effect.sync(() => {
          persisted.push(...entries);
        }),
      onEvent: (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      requestApproval: () => Effect.succeed({ decision: "accept" as const }),
    });
    return { outcome, fake, events, persisted, steering, interrupt };
  });

const toolEntries = (entries: ReadonlyArray<TranscriptEntry>) =>
  entries.filter(
    (entry): entry is Extract<TranscriptEntry, { role: "tool" }> => entry.role === "tool",
  );

type CompactionStarted = Extract<LoopEvent, { readonly type: "compaction_started" }>;
type CompactionFinished = Extract<LoopEvent, { readonly type: "compaction_finished" }>;

const compactionStarted = (events: ReadonlyArray<LoopEvent>): ReadonlyArray<CompactionStarted> =>
  events.filter((event): event is CompactionStarted => event.type === "compaction_started");

const compactionFinished = (events: ReadonlyArray<LoopEvent>): ReadonlyArray<CompactionFinished> =>
  events.filter((event): event is CompactionFinished => event.type === "compaction_finished");

describe("DirectApiLoop", () => {
  it.effect("normalizes duplicate tool-call ids against history and within a reply", () =>
    Effect.gen(function* () {
      const scripts: Array<FakeResponse> = [
        textTurn({
          model: "served-model",
          text: "",
          toolCalls: [toolCall("call_same", "echo", {})],
          usage: usage(),
        }),
        textTurn({
          model: "served-model",
          text: "",
          toolCalls: [toolCall("call_same", "echo", {}), toolCall("call_same", "echo", {})],
          usage: usage(),
        }),
        reply("done", { model: "served-model", usage: usage() }),
      ];
      const { outcome, fake, events } = yield* runLoop({ scripts });
      assert.equal(outcome.status, "completed");
      const assistants = outcome.entries.filter(
        (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
          entry.role === "assistant",
      );
      assert.equal(assistants.length, 3);
      const firstId = assistants[0]!.toolCalls[0]!.id;
      assert.equal(firstId, "call_same");
      const secondIds = assistants[1]!.toolCalls.map((call) => call.id);
      assert.equal(secondIds.length, 2);
      assert.notEqual(secondIds[0], "call_same");
      assert.notEqual(secondIds[1], "call_same");
      assert.notEqual(secondIds[0], secondIds[1]);
      for (const id of secondIds) assert.match(id, /^call_[0-9a-f]{24}$/);
      const results = toolEntries(outcome.entries);
      assert.deepEqual(
        results.map((entry) => entry.toolCallId),
        [firstId, ...secondIds],
      );
      assert.equal(fake.requests.length, 3);
      assert.equal(fake.requests[2]!.entries.length, outcome.entries.length - 1);
      assert.notEqual(assistants[0]!.model, undefined);
      assert.isAbove(events.length, 0);
    }),
  );

  it.effect(
    "runs parallel-safe calls with at most 6 concurrent and appends results in call order",
    () =>
      Effect.gen(function* () {
        const calls = Array.from({ length: 8 }, (_, index) =>
          toolCall(`call_${index}`, "read_file", { index }),
        );
        const fake = yield* makeFakeDirectApi({
          scripts: [
            textTurn({
              model: "served-model",
              text: "",
              toolCalls: calls,
              usage: usage(),
            }),
            reply("done", { model: "served-model", usage: usage() }),
          ],
        });
        const gates = yield* Effect.forEach(calls, () => Deferred.make<void>());
        const started = yield* Queue.unbounded<number>();
        const active = yield* Ref.make(0);
        const maxActive = yield* Ref.make(0);
        const tools: ToolRuntime = {
          definitions: () => [
            { name: "read_file", description: "read", parameters: { type: "object" } },
          ],
          prepare: (call) =>
            Effect.succeed({
              call,
              display: { kind: "read", subject: "file" },
              decision: { type: "run" },
              parallelSafe: true,
              sessionGrantKey: call.name,
              run: () =>
                Effect.gen(function* () {
                  const index = JSON.parse(call.arguments).index as number;
                  const current = yield* Ref.updateAndGet(active, (count) => count + 1);
                  yield* Ref.update(maxActive, (max) => Math.max(max, current));
                  yield* Queue.offer(started, index);
                  yield* Deferred.await(gates[index]!);
                  yield* Ref.update(active, (count) => count - 1);
                  return { isError: false, output: `result-${index}` };
                }),
            }),
        };
        const interrupt = yield* Deferred.make<void>();
        const events: Array<LoopEvent> = [];
        const fiber = yield* runTurn({
          model: "requested-model",
          system: "system",
          entries: [],
          userText: "hi",
          policy,
          toolContext: baseContext((text) => text),
          toolRuntime: tools,
          client: fake.client,
          redact: (text) => text,
          maxSteps: 100,
          maxOutputTokens: undefined,
          sessionGrants: new Set(),
          steering: makeTurnSteering(),
          interrupt,
          resolveImages: noImages,
          contextWindow: () => 128_000,
          persist: () => Effect.void,
          onEvent: (event) =>
            Effect.sync(() => {
              events.push(event);
            }),
          requestApproval: () => Effect.succeed({ decision: "accept" }),
        }).pipe(Effect.forkChild({ startImmediately: true }));

        const firstSix = yield* Effect.forEach(Array.from({ length: 6 }), () =>
          Queue.take(started),
        );
        for (const index of firstSix) yield* Deferred.succeed(gates[index]!, undefined);
        const lastTwo = yield* Effect.forEach(Array.from({ length: 2 }), () => Queue.take(started));
        for (const index of lastTwo) yield* Deferred.succeed(gates[index]!, undefined);
        const outcome = yield* Fiber.join(fiber);
        assert.equal(outcome.status, "completed");
        assert.equal(yield* Ref.get(maxActive), 6);
        assert.deepEqual(
          toolEntries(outcome.entries).map((entry) => entry.output),
          calls.map((_, index) => `result-${index}`),
        );
        assert.deepEqual(
          events
            .filter(
              (event): event is Extract<LoopEvent, { type: "tool_finished" }> =>
                event.type === "tool_finished",
            )
            .map((event) => event.tool.index),
          calls.map((_, index) => index),
        );
      }),
  );

  it.effect("declines a steer after the turn ended and consumes one queued before ending", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      const scripts: Array<FakeScript> = [
        blockedResponse({
          started,
          finish: Deferred.await(gate).pipe(
            Effect.as([
              { type: "model", model: "served-model" } as const,
              { type: "text", delta: "first reply" } as const,
              doneEvent({ text: "first reply", usage: usage() }),
            ]),
          ),
        }),
        reply("steered reply", { model: "served-model", usage: usage() }),
      ];
      const fake = yield* makeFakeDirectApi({ scripts });
      const steering = makeTurnSteering();
      const events: Array<LoopEvent> = [];
      const interrupt = yield* Deferred.make<void>();
      const tools = makeTool({ name: "echo" });
      const fiber = yield* runTurn({
        model: "requested-model",
        system: "system",
        entries: [],
        userText: "hello",
        policy,
        toolContext: baseContext((text) => text),
        toolRuntime: tools,
        client: fake.client,
        redact: (text) => text,
        maxSteps: 100,
        maxOutputTokens: undefined,
        sessionGrants: new Set(),
        steering,
        interrupt,
        resolveImages: noImages,
        contextWindow: () => 128_000,
        persist: () => Effect.void,
        onEvent: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        requestApproval: () => Effect.succeed({ decision: "accept" }),
      }).pipe(Effect.forkChild({ startImmediately: true }));

      yield* Deferred.await(started);
      assert.isTrue(steering.accept({ id: "steer-1", text: "change course" }));
      yield* Deferred.succeed(gate, undefined);
      const outcome = yield* Fiber.join(fiber);
      assert.equal(outcome.status, "completed");
      assert.equal(fake.requests.length, 2);
      assert.deepEqual(
        fake.requests[1]!.entries.filter((entry) => entry.role === "user").map((entry) =>
          entry.role === "user" ? entry.text : "",
        ),
        ["hello", "change course"],
      );
      assert.deepEqual(
        events
          .filter(
            (event): event is Extract<LoopEvent, { type: "steer_consumed" }> =>
              event.type === "steer_consumed",
          )
          .map((event) => event.id),
        ["steer-1"],
      );
      assert.isFalse(steering.accept({ id: "steer-late", text: "too late" }));
    }),
  );

  it.effect("declines an approval with feedback and continues the turn", () =>
    Effect.gen(function* () {
      const tools = makeTool({
        name: "shell",
        decision: { type: "ask", kind: "command", prompt: "Allow this shell command?" },
        run: () => Effect.succeed({ isError: false, output: "SHOULD NOT RUN" }),
      });
      const { outcome, fake, events, approvals } = yield* runLoop({
        tools,
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_1", "shell", { command: "echo hi" })],
            usage: usage(),
          }),
          reply("continued", { model: "served-model", usage: usage() }),
        ],
        approvalReply: () =>
          Effect.succeed({ decision: "decline", feedback: "use the editor instead" }),
      });
      assert.equal(outcome.status, "completed");
      assert.equal(approvals.length, 1);
      const results = toolEntries(outcome.entries);
      assert.equal(results.length, 1);
      assert.isTrue(results[0]!.isError);
      assert.include(results[0]!.output, "The user declined this action. Do not retry it");
      assert.include(results[0]!.output, "use the editor instead");
      assert.notInclude(results[0]!.output, "SHOULD NOT RUN");
      const toolFinished = events.find(
        (event): event is Extract<LoopEvent, { type: "tool_finished" }> =>
          event.type === "tool_finished",
      );
      assert.equal(toolFinished?.status, "denied");
      assert.equal(fake.requests.length, 2);
      const requestTool = fake.requests[1]!.entries.find((entry) => entry.role === "tool");
      assert.isTrue(requestTool?.role === "tool" && requestTool.isError);
    }),
  );

  it.effect("remembers acceptForSession grants but never overrides deny", () =>
    Effect.gen(function* () {
      const ran: Array<string> = [];
      const tools: ToolRuntime = {
        definitions: () => [
          { name: "edit_file", description: "edit", parameters: { type: "object" } },
          { name: "shell", description: "shell", parameters: { type: "object" } },
        ],
        prepare: (call) =>
          Effect.succeed({
            call,
            display: { kind: "file_change", subject: "a.txt" },
            decision:
              call.name === "edit_file"
                ? { type: "ask", kind: "file-change", prompt: "Allow edit?" }
                : { type: "deny", reason: "shell is not available in plan mode." },
            parallelSafe: false,
            sessionGrantKey: "shared",
            run: () =>
              Effect.sync(() => {
                ran.push(call.name);
                return { isError: false, output: `ran ${call.name}` };
              }),
          }),
      };
      const grants = new Set<string>();
      const result = yield* runLoop({
        tools,
        sessionGrants: grants,
        approvalReply: () => Effect.succeed({ decision: "acceptForSession" }),
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [
              toolCall("call_1", "edit_file", {}),
              toolCall("call_2", "edit_file", {}),
              toolCall("call_3", "shell", {}),
            ],
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.approvals.length, 1);
      assert.deepEqual(ran, ["edit_file", "edit_file"]);
      assert.isTrue(grants.has("shared"));
      const results = toolEntries(result.outcome.entries);
      assert.equal(results.length, 3);
      assert.isTrue(results[2]!.isError);
      assert.include(results[2]!.output, "Denied:");
    }),
  );

  it.effect.each([
    { decision: "accept" as const, label: "approval" },
    { decision: "acceptForSession" as const, label: "session grant" },
  ])("denies when a $label no longer covers the re-prepared tool grant", ({ decision }) =>
    Effect.gen(function* () {
      let prepares = 0;
      const runs: Array<string> = [];
      const tools: ToolRuntime = {
        definitions: () => [
          { name: "shell", description: "shell", parameters: { type: "object" } },
        ],
        prepare: (call) =>
          Effect.sync(() => {
            prepares += 1;
            return {
              call,
              display: { kind: "command" as const, subject: "printf safe" },
              decision: {
                type: "ask" as const,
                kind: "command" as const,
                prompt: "Allow this shell command?",
              },
              parallelSafe: false,
              sessionGrantKey:
                prepares === 1 ? "command:printf safe" : "command:printf /repo/.git/config",
              run: () =>
                Effect.sync(() => {
                  runs.push(call.id);
                  return { isError: false, output: "RAN" };
                }),
            };
          }),
      };
      const result = yield* runLoop({
        tools,
        approvalReply: () => Effect.succeed({ decision }),
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_1", "shell", { command: "printf safe" })],
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.approvals.length, 1);
      assert.equal(prepares, 2);
      assert.deepEqual(runs, []);
      const results = toolEntries(result.outcome.entries);
      assert.equal(results.length, 1);
      assert.isTrue(results[0]!.isError);
      assert.include(results[0]!.output, "Denied: This tool now needs approval.");
    }),
  );

  it.effect("ends the turn as completed after propose_plan without another request", () =>
    Effect.gen(function* () {
      const tools = makeTool({
        name: "propose_plan",
        decision: { type: "run" },
        display: { kind: "plan", subject: "Plan" },
        run: () =>
          Effect.succeed({
            isError: false,
            output: "The plan was shown to the user.",
            planMarkdown: "# Plan\n\nDo it.",
          }),
      });
      const { outcome, fake, events } = yield* runLoop({
        tools,
        scripts: [
          textTurn({
            model: "served-model",
            text: "Here is the plan.",
            toolCalls: [toolCall("call_plan", "propose_plan", { plan: "# Plan\n\nDo it." })],
            usage: usage(),
          }),
        ],
      });
      assert.equal(outcome.status, "completed");
      assert.equal(fake.requests.length, 1);
      const finished = events.find(
        (event): event is Extract<LoopEvent, { type: "tool_finished" }> =>
          event.type === "tool_finished" && event.tool.call.name === "propose_plan",
      );
      assert.equal(finished?.result.planMarkdown, "# Plan\n\nDo it.");
    }),
  );

  it.effect(
    "fails output limit, content filter, empty reply and step cap with exact messages",
    () =>
      Effect.gen(function* () {
        const outputLimit = yield* runLoop({
          scripts: [
            textTurn({
              model: "served-model",
              text: "partial",
              toolCalls: [toolCall("call_1", "echo", {})],
              stopReason: "length",
              usage: usage(),
            }),
          ],
        });
        assert.equal(outputLimit.outcome.status, "failed");
        assert.equal(
          outputLimit.outcome.error?.detail,
          "The reply reached the output limit. Raise Max output tokens in this provider's settings, or ask it to continue.",
        );
        const limitAssistant = outputLimit.outcome.entries.find(
          (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
            entry.role === "assistant",
        );
        assert.deepEqual(limitAssistant?.toolCalls, []);
        assert.isUndefined(outputLimit.events.find((event) => event.type === "tool_started"));

        const filtered = yield* runLoop({
          scripts: [
            textTurn({
              model: "served-model",
              text: "",
              stopReason: "content_filter",
            }),
          ],
        });
        assert.equal(filtered.outcome.status, "failed");
        assert.include(filtered.outcome.error?.detail ?? "", "content filter");

        const empty = yield* runLoop({
          scripts: [textTurn({ model: "served-model", text: "   ", usage: usage() })],
        });
        assert.equal(empty.outcome.status, "failed");
        assert.equal(empty.outcome.error?.detail, "The model returned an empty reply.");

        const capped = yield* runLoop({
          maxSteps: 1,
          scripts: [
            textTurn({
              model: "served-model",
              text: "",
              toolCalls: [toolCall("call_1", "echo", {})],
              usage: usage(),
            }),
          ],
        });
        assert.equal(capped.outcome.status, "failed");
        assert.equal(
          capped.outcome.error?.detail,
          "This turn reached its limit of 1 steps. Send a message to continue.",
        );
      }),
  );

  it.effect("interrupting mid-stream persists partial text without tool calls", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const never = yield* Deferred.make<void>();
      const fake = yield* makeFakeDirectApi({
        scripts: [
          blockedResponse({
            started,
            onInterrupt: interrupted,
            initial: [
              { type: "model", model: "served-model" },
              { type: "text", delta: "partial answer" },
            ],
            finish: Deferred.await(never).pipe(Effect.as([doneEvent({ text: "never" })])),
          }),
        ],
      });
      const interrupt = yield* Deferred.make<void>();
      const tools = makeTool({ name: "echo" });
      const events: Array<LoopEvent> = [];
      const fiber = yield* runTurn({
        model: "requested-model",
        system: "system",
        entries: [],
        userText: "hello",
        policy,
        toolContext: baseContext((text) => text),
        toolRuntime: tools,
        client: fake.client,
        redact: (text) => text,
        maxSteps: 100,
        maxOutputTokens: undefined,
        sessionGrants: new Set(),
        steering: makeTurnSteering(),
        interrupt,
        resolveImages: noImages,
        contextWindow: () => 128_000,
        persist: () => Effect.void,
        onEvent: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        requestApproval: () => Effect.succeed({ decision: "accept" }),
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(started);
      yield* Deferred.succeed(interrupt, undefined);
      const outcome: TurnOutcome = yield* Fiber.join(fiber);
      assert.equal(outcome.status, "interrupted");
      assert.isTrue(yield* Deferred.isDone(interrupted));
      const assistantEntry = outcome.entries.find(
        (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
          entry.role === "assistant",
      );
      assert.equal(assistantEntry?.text, "partial answer");
      assert.deepEqual(assistantEntry?.toolCalls, []);
      const completed = events.find(
        (event): event is Extract<LoopEvent, { type: "step_completed" }> =>
          event.type === "step_completed",
      );
      assert.equal(completed?.status, "interrupted");
    }),
  );

  it.effect(
    "redacts prompts, persisted assistant text, tool arguments and tool output while passing raw stream deltas",
    () =>
      Effect.gen(function* () {
        const key = "fw_TESTKEY000000000000000000";
        const redact = (text: string) => text.split(key).join("[REDACTED]");
        const tools = makeTool({
          name: "echo",
          run: () => Effect.succeed({ isError: false, output: `tool says ${key}` }),
        });
        const { outcome, events, persisted, fake } = yield* runLoop({
          redact,
          tools,
          scripts: [
            textTurn({
              model: `served-${key}`,
              text: `answer ${key}`,
              toolCalls: [toolCall(`call_${key}`, "echo", { value: key })],
              usage: usage(),
            }),
            reply(`final ${key}`, { model: `served-${key}`, usage: usage() }),
          ],
        });
        assert.isTrue(
          events.some(
            (event) =>
              (event.type === "text" || event.type === "reasoning") && event.text.includes(key),
          ),
        );
        const redactedEvents = events.filter(
          (event) => event.type !== "text" && event.type !== "reasoning",
        );
        const serialized = JSON.stringify({
          events: redactedEvents,
          persisted,
          entries: outcome.entries,
        });
        assert.notInclude(serialized, key);
        assert.include(serialized, "[REDACTED]");
        assert.notInclude(JSON.stringify(fake.requests), key);
        const assistantEntry = outcome.entries.find(
          (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
            entry.role === "assistant",
        );
        assert.equal(assistantEntry?.model, "served-[REDACTED]");
        const returnedId = assistantEntry?.toolCalls[0]?.id;
        assert.match(returnedId ?? "", /^call_[0-9a-f]{24}$/);
        const toolEntry = toolEntries(outcome.entries)[0]!;
        assert.equal(toolEntry.toolCallId, returnedId);
        assert.equal(toolEntry.output, "tool says [REDACTED]");
        assert.isTrue(
          events
            .filter((event) => event.type === "model")
            .every((event) => event.type === "model" && event.model === "served-[REDACTED]"),
        );
      }),
  );

  it.effect("adds an interrupted tool result when interrupted during a tool run", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const tools = makeTool({
        name: "shell",
        run: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(gate);
            return { isError: false, output: "late" };
          }),
      });
      const fake = yield* makeFakeDirectApi({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_1", "shell", { command: "sleep 30" })],
            usage: usage(),
          }),
        ],
      });
      const interrupt = yield* Deferred.make<void>();
      const toolsRuntime = tools;
      const events: Array<LoopEvent> = [];
      const fiber = yield* runTurn({
        model: "requested-model",
        system: "system",
        entries: [],
        userText: "hello",
        policy,
        toolContext: baseContext((text) => text),
        toolRuntime: toolsRuntime,
        client: fake.client,
        redact: (text) => text,
        maxSteps: 100,
        maxOutputTokens: undefined,
        sessionGrants: new Set(),
        steering: makeTurnSteering(),
        interrupt,
        resolveImages: noImages,
        contextWindow: () => 128_000,
        persist: () => Effect.void,
        onEvent: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        requestApproval: () => Effect.succeed({ decision: "accept" }),
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(started);
      yield* Deferred.succeed(interrupt, undefined);
      const outcome = yield* Fiber.join(fiber);
      assert.equal(outcome.status, "interrupted");
      const results = toolEntries(outcome.entries);
      assert.equal(results.length, 1);
      assert.equal(results[0]!.output, INTERRUPTED_TOOL_OUTPUT);
      assert.isTrue(results[0]!.isError);
      const finished = events.find(
        (event): event is Extract<LoopEvent, { type: "tool_finished" }> =>
          event.type === "tool_finished",
      );
      assert.equal(finished?.status, "interrupted");
    }),
  );

  it.effect("reads tool definitions from the runtime at every step", () =>
    Effect.gen(function* () {
      let calls = 0;
      const tools: ToolRuntime = {
        definitions: () => {
          calls += 1;
          const name = calls === 1 ? "first_tool" : "second_tool";
          return [
            {
              name,
              description: name,
              parameters: { type: "object", properties: {} },
            },
          ];
        },
        prepare: (call) =>
          Effect.succeed({
            call,
            display: { kind: "read" as const, subject: call.name },
            decision: { type: "run" as const },
            parallelSafe: false,
            sessionGrantKey: call.name,
            run: () => Effect.succeed({ isError: false, output: `ran ${call.name}` }),
          }),
      };
      const { outcome, fake } = yield* runLoop({
        tools,
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_1", "first_tool", {})],
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(outcome.status, "completed");
      assert.equal(calls, 2);
      assert.deepEqual(
        fake.requests.map((request) => request.tools.map((tool) => tool.name)),
        [["first_tool"], ["second_tool"]],
      );
    }),
  );

  it.effect(
    "auto compacts at the threshold and skips it when the entries after the summary are small",
    () =>
      Effect.gen(function* () {
        const compacted = yield* runLoop({
          contextWindow: () => 1_000,
          userText: "a".repeat(3_300),
          scripts: [
            reply("HANDOFF", { usage: usage(30, 10) }),
            reply("done", { model: "served-model", usage: usage() }),
          ],
        });
        assert.equal(compacted.outcome.status, "completed");
        assert.equal(compacted.fake.requests.length, 2);
        const summarizeRequest = compacted.fake.requests[0]!;
        assert.equal(summarizeRequest.system, SUMMARY_SYSTEM_PROMPT);
        assert.deepEqual(summarizeRequest.tools, []);
        const modelRequest = compacted.fake.requests[1]!;
        assert.deepEqual(
          modelRequest.entries.map((entry) => entry.role),
          ["summary"],
        );
        assert.equal(modelRequest.currentTurnStart, 0);
        const started = compactionStarted(compacted.events);
        const finished = compactionFinished(compacted.events);
        assert.equal(started.length, 1);
        assert.equal(finished.length, 1);
        assert.equal(started[0]!.id, finished[0]!.id);
        assert.equal(started[0]!.trigger, "auto");
        assert.isAtLeast(started[0]!.beforeTokens, 800);
        assert.equal(finished[0]!.status, "completed");
        assert.deepEqual(finished[0]!.usage, usage(30, 10));
        assert.include(finished[0]!.summary ?? "", "HANDOFF");
        const summaryEntries = compacted.outcome.entries.filter(
          (entry): entry is Extract<TranscriptEntry, { role: "summary" }> =>
            entry.role === "summary",
        );
        assert.equal(summaryEntries.length, 1);
        assert.isTrue(summaryEntries[0]!.text.startsWith(`${SUMMARY_HEADING}\n\n`));
        assert.equal(summaryEntries[0]!.beforeTokens, started[0]!.beforeTokens);
        assert.equal(summaryEntries[0]!.afterTokens, finished[0]!.afterTokens);
        assert.isAtLeast(summaryEntries[0]!.beforeTokens ?? 0, 800);

        const guarded = yield* runLoop({
          contextWindow: () => 1_000,
          entries: [{ role: "summary", text: "S".repeat(3_600) }],
          userText: "hello",
          scripts: [reply("done", { model: "served-model", usage: usage() })],
        });
        assert.equal(guarded.outcome.status, "completed");
        assert.equal(guarded.fake.requests.length, 1);
        assert.equal(compactionStarted(guarded.events).length, 0);
        assert.equal(compactionFinished(guarded.events).length, 0);
        assert.equal(guarded.persisted.filter((entry) => entry.role === "summary").length, 0);
        assert.equal(guarded.outcome.entries.filter((entry) => entry.role === "summary").length, 1);
      }),
  );

  it.effect(
    "compacts once on context overflow and retries the step, but fails on a second overflow",
    () =>
      Effect.gen(function* () {
        const overflow = fakeError({
          kind: "context_overflow",
          detail: "too big",
          status: 400,
        });
        const retried = yield* runLoop({
          contextWindow: () => 1_000,
          scripts: [
            errorResponse(overflow),
            reply("HANDOFF", { usage: usage(30, 10) }),
            reply("done", { model: "served-model", usage: usage(100, 20) }),
          ],
        });
        assert.equal(retried.outcome.status, "completed");
        assert.equal(retried.fake.requests.length, 3);
        assert.equal(retried.fake.requests[1]!.system, SUMMARY_SYSTEM_PROMPT);
        assert.deepEqual(retried.fake.requests[1]!.tools, []);
        assert.deepEqual(
          retried.fake.requests[2]!.entries.map((entry) => entry.role),
          ["summary"],
        );
        assert.equal(retried.fake.requests[2]!.currentTurnStart, 0);
        const started = compactionStarted(retried.events);
        const finished = compactionFinished(retried.events);
        assert.equal(started.length, 1);
        assert.equal(started[0]!.trigger, "overflow");
        assert.equal(finished[0]!.status, "completed");
        assert.deepEqual(finished[0]!.usage, usage(30, 10));
        const stepCompleted = retried.events.filter(
          (event): event is Extract<LoopEvent, { type: "step_completed" }> =>
            event.type === "step_completed",
        );
        assert.equal(stepCompleted.length, 1);
        assert.equal(stepCompleted[0]!.status, "completed");
        assert.deepEqual(stepCompleted[0]!.usage, usage(100, 20));

        const failed = yield* runLoop({
          contextWindow: () => 1_000,
          scripts: [
            errorResponse(overflow),
            reply("HANDOFF", { usage: usage(30, 10) }),
            errorResponse(overflow),
          ],
        });
        assert.equal(failed.outcome.status, "failed");
        assert.equal(failed.outcome.error?.kind, "context_overflow");
        assert.equal(failed.fake.requests.length, 3);
        assert.equal(compactionStarted(failed.events).length, 1);
        assert.equal(compactionFinished(failed.events)[0]!.status, "completed");
        assert.deepEqual(
          failed.persisted.map((entry) => entry.role),
          ["user", "summary"],
        );
      }),
  );

  it.effect("compacts on generic invalid_request only above 60 % of the window", () =>
    Effect.gen(function* () {
      const invalid = fakeError({
        kind: "invalid_request",
        detail: "Invalid request.",
        status: 400,
      });
      const above = yield* runLoop({
        contextWindow: () => 1_000,
        userText: "x".repeat(2_400),
        scripts: [
          errorResponse(invalid),
          reply("HANDOFF", { usage: usage(20, 5) }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(above.outcome.status, "completed");
      assert.equal(compactionStarted(above.events)[0]?.trigger, "overflow");
      assert.equal(compactionFinished(above.events)[0]?.status, "completed");
      assert.equal(above.fake.requests.length, 3);

      const below = yield* runLoop({
        contextWindow: () => 1_000,
        userText: "hi",
        scripts: [errorResponse(invalid)],
      });
      assert.equal(below.outcome.status, "failed");
      assert.equal(below.outcome.error?.kind, "invalid_request");
      assert.equal(below.fake.requests.length, 1);
      assert.equal(compactionStarted(below.events).length, 0);
    }),
  );

  it.effect(
    "a failed auto compaction leaves history untouched and is not retried in the turn",
    () =>
      Effect.gen(function* () {
        const result = yield* runLoop({
          contextWindow: () => 1_000,
          userText: "a".repeat(3_300),
          scripts: [
            errorResponse(fakeError({ kind: "server", detail: "summary failed" })),
            textTurn({
              model: "served-model",
              text: "",
              toolCalls: [toolCall("call_1", "echo", {})],
              usage: usage(900, 10),
            }),
            reply("done", { model: "served-model", usage: usage() }),
          ],
        });
        assert.equal(result.outcome.status, "completed");
        assert.equal(result.fake.requests.length, 3);
        assert.equal(result.fake.requests[0]!.system, SUMMARY_SYSTEM_PROMPT);
        assert.notEqual(result.fake.requests[2]!.system, SUMMARY_SYSTEM_PROMPT);
        assert.equal(compactionStarted(result.events).length, 1);
        assert.equal(compactionFinished(result.events).length, 1);
        assert.equal(compactionFinished(result.events)[0]!.status, "failed");
        assert.deepEqual(
          result.persisted.map((entry) => entry.role),
          ["user", "assistant", "tool", "assistant"],
        );
        assert.isFalse(result.outcome.entries.some((entry) => entry.role === "summary"));
      }),
  );

  it.effect("an interrupted auto compaction leaves history untouched and ends interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const never = yield* Deferred.make<void>();
      const interrupt = yield* Deferred.make<void>();
      const fiber = yield* runLoop({
        contextWindow: () => 1_000,
        userText: "a".repeat(3_300),
        interrupt,
        scripts: [
          blockedResponse({
            started,
            finish: Deferred.await(never).pipe(
              Effect.as<ReadonlyArray<ReturnType<typeof doneEvent>>>([
                doneEvent({ text: "never" }),
              ]),
            ),
          }),
        ],
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(started);
      yield* Deferred.succeed(interrupt, undefined);
      const result = yield* Fiber.join(fiber);
      assert.equal(result.outcome.status, "interrupted");
      assert.equal(result.fake.requests.length, 1);
      const finished = compactionFinished(result.events);
      assert.equal(finished.length, 1);
      assert.equal(finished[0]!.status, "interrupted");
      assert.isUndefined(finished[0]!.usage);
      assert.deepEqual(
        result.persisted.map((entry) => entry.role),
        ["user"],
      );
      assert.equal(result.outcome.entries.filter((entry) => entry.role === "summary").length, 0);
    }),
  );

  it.effect(
    "mid-turn compaction continues with a valid summary-only request and currentTurnStart 0",
    () =>
      Effect.gen(function* () {
        const tools = makeTool({
          name: "echo",
          run: () => Effect.succeed({ isError: false, output: "y".repeat(4_000) }),
        });
        const result = yield* runLoop({
          tools,
          contextWindow: () => 1_000,
          scripts: [
            textTurn({
              model: "served-model",
              text: "",
              toolCalls: [toolCall("call_1", "echo", {})],
              usage: usage(10, 5),
            }),
            reply("HANDOFF", { usage: usage(20, 10) }),
            reply("done", { model: "served-model", usage: usage() }),
          ],
        });
        assert.equal(result.outcome.status, "completed");
        assert.equal(result.fake.requests.length, 3);
        const summarizeRequest = result.fake.requests[1]!;
        assert.equal(summarizeRequest.system, SUMMARY_SYSTEM_PROMPT);
        assert.deepEqual(summarizeRequest.tools, []);
        assert.include(
          summarizeRequest.entries[0]?.role === "user" ? summarizeRequest.entries[0].text : "",
          "## Tool result: echo",
        );
        const nextRequest = result.fake.requests[2]!;
        assert.equal(nextRequest.currentTurnStart, 0);
        assert.deepEqual(
          nextRequest.entries.map((entry) => entry.role),
          ["summary"],
        );
        assert.deepEqual(
          nextRequest.tools.map((tool) => tool.name),
          ["echo"],
        );
        assert.equal(compactionStarted(result.events)[0]?.trigger, "auto");
        assert.deepEqual(
          result.persisted.map((entry) => entry.role),
          ["user", "assistant", "tool", "summary", "assistant"],
        );
      }),
  );

  it.effect(
    "runCompaction compacts a manual turn, persists only the summary, and closes steering",
    () =>
      Effect.gen(function* () {
        const steering = makeTurnSteering();
        assert.isTrue(steering.accept({ id: "pending", text: "later" }));
        const result = yield* runCompact({
          steering,
          entries: [
            { role: "user", text: "old goal" },
            { role: "assistant", text: "working", toolCalls: [] },
          ],
          scripts: [reply("HANDOFF", { usage: usage(25, 8) })],
        });
        assert.equal(result.outcome.status, "completed");
        assert.equal(result.fake.requests.length, 1);
        const request = result.fake.requests[0]!;
        assert.equal(request.system, SUMMARY_SYSTEM_PROMPT);
        assert.deepEqual(request.tools, []);
        assert.equal(request.entries.length, 1);
        const message = request.entries[0]!;
        assert.equal(message.role, "user");
        if (message.role === "user") {
          assert.include(message.text, "## User");
          assert.include(message.text, "old goal");
        }
        assert.equal(result.persisted.length, 1);
        const entry = result.persisted[0]!;
        assert.equal(entry.role, "summary");
        if (entry.role === "summary") {
          assert.isTrue(entry.text.startsWith(`${SUMMARY_HEADING}\n\n`));
          assert.include(entry.text, "HANDOFF");
          assert.isAbove(entry.beforeTokens ?? 0, 0);
          assert.isAbove(entry.afterTokens ?? 0, 0);
        }
        const started = compactionStarted(result.events);
        const finished = compactionFinished(result.events);
        assert.equal(started[0]!.trigger, "manual");
        assert.equal(finished[0]!.status, "completed");
        assert.deepEqual(finished[0]!.usage, usage(25, 8));
        assert.equal(finished[0]!.summary, "HANDOFF");
        assert.equal(result.events.filter((event) => event.type === "steer_cancelled").length, 1);
        assert.isFalse(steering.accept({ id: "late", text: "no" }));
      }),
  );

  it.effect(
    "runCompaction reports nothing to compact without calling the model or storing a row",
    () =>
      Effect.gen(function* () {
        for (const entries of [
          [],
          [{ role: "summary", text: "only a summary" }] as ReadonlyArray<TranscriptEntry>,
        ]) {
          const result = yield* runCompact({ entries, scripts: [] });
          assert.equal(result.outcome.status, "completed");
          assert.equal(result.fake.requests.length, 0);
          assert.equal(result.persisted.length, 0);
          const started = compactionStarted(result.events);
          const finished = compactionFinished(result.events);
          assert.equal(started.length, 1);
          assert.equal(started[0]!.trigger, "manual");
          assert.equal(finished.length, 1);
          assert.equal(finished[0]!.status, "completed");
          assert.equal(finished[0]!.summary, "Nothing to compact yet.");
        }
      }),
  );

  it.effect(
    "runCompaction returns a failed outcome on error and interrupted on interrupt without new rows",
    () =>
      Effect.gen(function* () {
        const failed = yield* runCompact({
          entries: [{ role: "user", text: "hi" }],
          scripts: [errorResponse(fakeError({ kind: "server", detail: "nope" }))],
        });
        assert.equal(failed.outcome.status, "failed");
        assert.equal(failed.outcome.error?.detail, "nope");
        assert.equal(failed.persisted.length, 0);
        assert.equal(compactionFinished(failed.events)[0]!.status, "failed");
        assert.equal(failed.outcome.entries.length, 1);

        const steering = makeTurnSteering();
        assert.isTrue(steering.accept({ id: "pending", text: "later" }));
        const started = yield* Deferred.make<void>();
        const never = yield* Deferred.make<void>();
        const interrupt = yield* Deferred.make<void>();
        const fiber = yield* runCompact({
          entries: [{ role: "user", text: "hi" }],
          steering,
          interrupt,
          scripts: [
            blockedResponse({
              started,
              finish: Deferred.await(never).pipe(
                Effect.as<ReadonlyArray<ReturnType<typeof doneEvent>>>([
                  doneEvent({ text: "never" }),
                ]),
              ),
            }),
          ],
        }).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(started);
        yield* Deferred.succeed(interrupt, undefined);
        const interrupted = yield* Fiber.join(fiber);
        assert.equal(interrupted.outcome.status, "interrupted");
        assert.equal(interrupted.persisted.length, 0);
        assert.equal(compactionFinished(interrupted.events)[0]!.status, "interrupted");
        assert.equal(
          interrupted.events.filter((event) => event.type === "steer_cancelled").length,
          1,
        );
        assert.isFalse(steering.accept({ id: "late", text: "no" }));
      }),
  );

  it.effect("two compactions in a row keep the first summary's facts in the next input", () =>
    Effect.gen(function* () {
      const first = yield* runCompact({
        entries: [
          { role: "user", text: "older question" },
          { role: "user", text: "newer goal" },
        ],
        scripts: [reply("FIRST-FACT: src/main.ts exports run")],
      });
      assert.equal(first.outcome.status, "completed");
      const firstStored = first.persisted[0]!;
      assert.equal(firstStored.role, "summary");
      const second = yield* runCompact({
        entries: [firstStored, { role: "user", text: "next goal" }],
        scripts: [reply("NEW-SUMMARY")],
      });
      assert.equal(second.outcome.status, "completed");
      const message = second.fake.requests[0]!.entries[0]!;
      assert.equal(message.role, "user");
      if (message.role === "user") {
        assert.include(message.text, "## Earlier summary");
        assert.include(message.text, "FIRST-FACT: src/main.ts exports run");
        assert.include(message.text, "next goal");
      }
      const secondStored = second.persisted[0]!;
      assert.equal(secondStored.role, "summary");
      if (secondStored.role === "summary") {
        assert.include(secondStored.text, "NEW-SUMMARY");
        assert.include(secondStored.text, "next goal");
      }
    }),
  );

  it.effect("passes effort and user images to the request and persists the image refs", () =>
    Effect.gen(function* () {
      const imageRef: ImageRef = {
        key: "attachment:img-1",
        name: "diagram.png",
        mimeType: "image/png",
        sizeBytes: 12,
      };
      const resolvedEntries: Array<ReadonlyArray<TranscriptEntry>> = [];
      const data: ImageData = { mimeType: "image/png", base64: "AAAA" };
      const result = yield* runLoop({
        effort: "high",
        userImages: [imageRef],
        resolveImages: (entries) =>
          Effect.sync(() => {
            resolvedEntries.push(entries);
            return new Map([[imageRef.key, data]]);
          }),
        scripts: [reply("done", { model: "served-model", usage: usage() })],
      });
      assert.equal(result.outcome.status, "completed");
      const request = result.fake.requests[0]!;
      assert.equal(request.effort, "high");
      assert.deepEqual(request.images?.get(imageRef.key), data);
      const userEntry = request.entries.find((entry) => entry.role === "user");
      assert.equal(userEntry?.role, "user");
      if (userEntry?.role === "user") assert.deepEqual(userEntry.images, [imageRef]);
      assert.isAtLeast(resolvedEntries.length, 1);
      const persistedUser = result.persisted.find((entry) => entry.role === "user");
      assert.equal(persistedUser?.role, "user");
      if (persistedUser?.role === "user") assert.deepEqual(persistedUser.images, [imageRef]);
    }),
  );

  it.effect("puts tool result and steer images on entries and redacts image names", () =>
    Effect.gen(function* () {
      const key = "fw_TESTKEY000000000000000000";
      const redact = (text: string) => text.split(key).join("[REDACTED]");
      const toolImage: ImageRef = {
        key: "sha256:abcdef",
        name: `render-${key}.png`,
        mimeType: "image/png",
        sizeBytes: 10,
      };
      const steerImage: ImageRef = {
        key: "attachment:steer-1",
        name: `steer-${key}.jpg`,
        mimeType: "image/jpeg",
        sizeBytes: 8,
      };
      const tools: ToolRuntime = {
        definitions: () => [
          { name: "screenshot", description: "shot", parameters: { type: "object" } },
        ],
        prepare: (call) =>
          Effect.succeed({
            call,
            display: { kind: "read", subject: call.name },
            decision: { type: "run" },
            parallelSafe: false,
            sessionGrantKey: call.name,
            run: () => Effect.succeed({ isError: false, output: "captured", images: [toolImage] }),
          }),
      };
      const steering = makeTurnSteering();
      assert.isTrue(steering.accept({ id: "steer-1", text: "look here", images: [steerImage] }));
      const dataByKey = new Map<string, ImageData>([
        [toolImage.key, { mimeType: "image/png", base64: "BBBB" }],
        [steerImage.key, { mimeType: "image/jpeg", base64: "CCCC" }],
      ]);
      const result = yield* runLoop({
        tools,
        steering,
        redact,
        resolveImages: (entries) =>
          Effect.sync(() => {
            const map = new Map<string, ImageData>();
            for (const entry of entries) {
              if (entry.role !== "user" && entry.role !== "tool") continue;
              for (const image of entry.images ?? []) {
                const data = dataByKey.get(image.key);
                if (data !== undefined) map.set(image.key, data);
              }
            }
            return map;
          }),
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_1", "screenshot", {})],
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.fake.requests.length, 2);
      const second = result.fake.requests[1]!;
      const toolEntry = second.entries.find((entry) => entry.role === "tool");
      assert.equal(toolEntry?.role, "tool");
      if (toolEntry?.role === "tool") {
        assert.equal(toolEntry.images?.length, 1);
        assert.equal(toolEntry.images?.[0]?.key, toolImage.key);
        assert.notInclude(toolEntry.images?.[0]?.name ?? "", key);
        assert.include(toolEntry.images?.[0]?.name ?? "", "[REDACTED]");
      }
      assert.equal(second.images?.get(toolImage.key)?.base64, "BBBB");
      const steerEntry = second.entries.find(
        (entry) => entry.role === "user" && entry.text === "look here",
      );
      assert.equal(steerEntry?.role, "user");
      if (steerEntry?.role === "user") {
        assert.equal(steerEntry.images?.length, 1);
        assert.equal(steerEntry.images?.[0]?.key, steerImage.key);
        assert.notInclude(steerEntry.images?.[0]?.name ?? "", key);
      }
      assert.equal(second.images?.get(steerImage.key)?.base64, "CCCC");
      const persistedTool = result.persisted.find((entry) => entry.role === "tool");
      assert.equal(persistedTool?.role, "tool");
      if (persistedTool?.role === "tool") {
        assert.equal(persistedTool.images?.[0]?.key, toolImage.key);
        assert.notInclude(JSON.stringify(persistedTool), key);
      }
      const persistedSteer = result.persisted.find(
        (entry) => entry.role === "user" && entry.text === "look here",
      );
      assert.equal(persistedSteer?.role, "user");
      if (persistedSteer?.role === "user") {
        assert.equal(persistedSteer.images?.[0]?.key, steerImage.key);
        assert.notInclude(JSON.stringify(persistedSteer), key);
      }
    }),
  );

  it.effect(
    "carries widened MCP ask kinds, appName and display through approval and redacts them",
    () =>
      Effect.gen(function* () {
        const key = "fw_TESTKEY000000000000000000";
        const redact = (text: string) => text.split(key).join("[REDACTED]");
        const tools: ToolRuntime = {
          definitions: () => [
            { name: "mcp__srv__run", description: "run", parameters: { type: "object" } },
          ],
          prepare: (call) =>
            Effect.succeed({
              call,
              display: {
                kind: "mcp",
                subject: `srv-${key}: run`,
                mcp: {
                  serverName: `srv-${key}`,
                  toolName: `run-${key}`,
                  title: `Title ${key}`,
                },
              },
              decision: {
                type: "ask",
                kind: "mcp-elicitation",
                prompt: `Allow ${key}?`,
                appName: `app-${key}`,
              },
              parallelSafe: false,
              sessionGrantKey: "mcp\0srv\0run",
              run: () => Effect.succeed({ isError: false, output: "ok" }),
            }),
        };
        const interrupt = yield* Deferred.make<void>();
        const steering = makeTurnSteering();
        const fake = yield* makeFakeDirectApi({
          scripts: [
            textTurn({
              model: "served-model",
              text: "",
              toolCalls: [toolCall("call_1", "mcp__srv__run", {})],
              usage: usage(),
            }),
            reply("done", { model: "served-model", usage: usage() }),
          ],
        });
        const events: Array<LoopEvent> = [];
        const approvals: Array<{ readonly kind: string; readonly appName?: string }> = [];
        const persisted: Array<TranscriptEntry> = [];
        const outcome = yield* runTurn({
          model: "requested-model",
          system: "system",
          entries: [],
          userText: "hello",
          policy,
          toolContext: baseContext(redact),
          toolRuntime: tools,
          client: fake.client,
          redact,
          maxSteps: 100,
          maxOutputTokens: undefined,
          sessionGrants: new Set(),
          steering,
          interrupt,
          resolveImages: noImages,
          contextWindow: () => 128_000,
          persist: (entries) =>
            Effect.sync(() => {
              persisted.push(...entries);
            }),
          onEvent: (event) =>
            Effect.sync(() => {
              events.push(event);
            }),
          requestApproval: (request) =>
            Effect.sync(() => {
              approvals.push({
                kind: request.kind,
                ...(request.appName === undefined ? {} : { appName: request.appName }),
              });
              return { decision: "accept" as const };
            }),
        });
        assert.equal(outcome.status, "completed");
        assert.equal(approvals.length, 1);
        assert.equal(approvals[0]!.kind, "mcp-elicitation");
        assert.equal(approvals[0]!.appName, "app-[REDACTED]");
        const started = events.find(
          (event): event is Extract<LoopEvent, { type: "tool_started" }> =>
            event.type === "tool_started",
        );
        assert.equal(started?.tool.display.kind, "mcp");
        assert.equal(started?.tool.display.mcp?.serverName, "srv-[REDACTED]");
        assert.equal(started?.tool.display.mcp?.toolName, "run-[REDACTED]");
        assert.equal(started?.tool.display.mcp?.title, "Title [REDACTED]");
        const decision = started?.tool.decision;
        assert.equal(decision?.type, "ask");
        if (decision?.type === "ask") {
          assert.equal(decision.kind, "mcp-elicitation");
          assert.equal(decision.appName, "app-[REDACTED]");
        }
        assert.notInclude(JSON.stringify({ events, approvals, persisted }), key);
      }),
  );

  it.effect("replays an encrypted reasoning block unchanged on the next step", () =>
    Effect.gen(function* () {
      const encrypted = {
        type: "encrypted" as const,
        id: "rs_1",
        data: "opaque-encrypted-blob",
        text: "visible summary",
      };
      const result = yield* runLoop({
        tools: makeTool({ name: "echo" }),
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            reasoning: [encrypted],
            toolCalls: [toolCall("call_1", "echo", {})],
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.fake.requests.length, 2);
      const assistant = result.fake.requests[1]!.entries.find(
        (entry) => entry.role === "assistant",
      );
      assert.equal(assistant?.role, "assistant");
      if (assistant?.role === "assistant") {
        assert.deepEqual(assistant.reasoning, [encrypted]);
      }
      const reasoningEvent = result.events.find(
        (event): event is Extract<LoopEvent, { readonly type: "step_completed" }> =>
          event.type === "step_completed",
      );
      assert.include(
        reasoningEvent?.reasoning.find((block) => block.type === "encrypted")?.text ?? "",
        "visible summary",
      );
    }),
  );
});
