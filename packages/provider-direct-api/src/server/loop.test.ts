import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

import {
  blockedResponse,
  doneEvent,
  makeFakeDirectApi,
  reply,
  textTurn,
  toolCall,
  usage,
  type FakeResponse,
  type FakeScript,
} from "./fakeDirectApi.testkit.ts";
import { INTERRUPTED_TOOL_OUTPUT } from "./history.ts";
import {
  makeTurnSteering,
  runTurn,
  type LoopApprovalResult,
  type LoopEvent,
  type LoopToolInfo,
  type TurnOutcome,
} from "./loop.ts";
import type {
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
  readonly sessionGrants?: Set<string>;
  readonly redact?: (text: string) => string;
  readonly approvalReply?: (request: {
    readonly tool: LoopToolInfo;
    readonly prompt: string;
  }) => Effect.Effect<LoopApprovalResult>;
}

const runLoop = (options: RunLoopOptions) =>
  Effect.gen(function* () {
    const fake = yield* makeFakeDirectApi({ scripts: options.scripts });
    const interrupt = yield* Deferred.make<void>();
    const steering = makeTurnSteering();
    const events: Array<LoopEvent> = [];
    const persisted: Array<TranscriptEntry> = [];
    const approvals: Array<{ readonly tool: LoopToolInfo; readonly prompt: string }> = [];
    const tools = options.tools ?? makeTool({ name: "echo" });
    const redact = options.redact ?? ((text: string) => text);
    const outcome = yield* runTurn({
      model: "requested-model",
      system: "system",
      entries: options.entries ?? [],
      userText: "hello",
      tools: tools.definitions(policy),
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

const toolEntries = (entries: ReadonlyArray<TranscriptEntry>) =>
  entries.filter(
    (entry): entry is Extract<TranscriptEntry, { role: "tool" }> => entry.role === "tool",
  );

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
          tools: tools.definitions(policy),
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
        tools: tools.definitions(policy),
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
        tools: tools.definitions(policy),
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
        tools: toolsRuntime.definitions(policy),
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
});
